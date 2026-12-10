import Network
import SwiftUI

// The native transport has one active SSH socket. Every successful login owns a
// fresh ID, so delayed operations from an old host cannot use the new socket.
@MainActor final class SSHConnection: ObservableObject {
    enum Status: Equatable {
        case disconnected, connecting, connected, reconnecting, waitingForNetwork, suspended
        var label: String {
            switch self {
            case .connected: "SSH 已连接"
            case .connecting: "正在连接…"
            case .reconnecting: "连接已中断，正在重连…"
            case .waitingForNetwork: "等待网络恢复"
            case .suspended: "等待返回前台"
            case .disconnected: "未连接"
            }
        }
    }
    @Published private(set) var remote: Remote?
    @Published private(set) var status = Status.disconnected
    @Published private(set) var errorText = ""
    @Published private(set) var paused = false
    private(set) var host: Host?
    private var desired = false
    private var online = true
    private(set) var background = false
    private var backgroundID: UIBackgroundTaskIdentifier = .invalid
    private var networkSignature: String?
    private var worker: Task<Void,Never>?
    private var generation = UUID()
    private var attempt = 0
    private let monitor: NWPathMonitor?
    private let defaults: UserDefaults
    private let login: (Host,String) async throws -> Void

    init(monitorNetwork: Bool = true, defaults: UserDefaults = .standard,
         login: @escaping (Host,String) async throws -> Void = { host,owner in
             try await SSH.shared.connectVerified(host,owner:owner)
         }) {
        self.defaults = defaults
        self.login = login
        monitor = monitorNetwork ? NWPathMonitor() : nil
        monitor?.pathUpdateHandler = { [weak self] path in
            let interfaces = path.availableInterfaces.filter { path.usesInterfaceType($0.type) }.map(\.name).sorted()
            let signature = interfaces.joined(separator:",") + "-v4:\(path.supportsIPv4)-v6:\(path.supportsIPv6)"
            Task { @MainActor in self?.networkChanged(available:path.status == .satisfied,signature:signature) }
        }
        monitor?.start(queue:DispatchQueue(label:"ClaudeRemote.network"))
    }
    deinit { monitor?.cancel(); worker?.cancel() }

    static let delays = [1,2,4,8,15,30]
    nonisolated static func peerDetached(_ text: String) -> Bool {
        ["PEER_DETACHED","原终端连接已更换","已在其他设备接管","已在其他终端接管"].contains(where:text.contains)
    }
    nonisolated static func transportError(_ text: String) -> Bool {
        if peerDetached(text) { return false }
        return text.range(of:"SSH|断开|已结束|已切换|已更换|读取中断|写入中断|远端命令超时|network|no route|resolve host|socket|disconnected|timeout|timed out|reset|refused|unreachable|EOF|broken pipe|channel|write failed|connection|screen lock",options:[.regularExpression,.caseInsensitive]) != nil
    }
    private func manualKey(_ id: UUID) -> String { "ssh.manualDisconnect."+id.uuidString }
    func wasDisconnected(_ hostID: UUID) -> Bool { defaults.bool(forKey:manualKey(hostID)) }
    func select(_ target: Host, explicitly: Bool = false) {
        let changed = target.id != host?.id || target.endpoint != host?.endpoint || target.pin != host?.pin
        if changed {
            if let old = host, old.id != target.id { WorkActivity.shared.clear(host:old.id) }
            invalidate(); desired = false; host = target; attempt = 0; errorText = ""; status = .disconnected
        }
        if explicitly { defaults.removeObject(forKey:manualKey(target.id)) }
        guard !target.pin.isEmpty, !defaults.bool(forKey:manualKey(target.id)) else { return }
        if desired && !explicitly { return }
        desired = true; defaults.set(target.id.uuidString,forKey:"ssh.lastHost")
        if remote != nil { return }
        schedule(after:0)
    }
    func disconnect(manual: Bool = true) {
        if let host { WorkActivity.shared.clear(host:host.id) }
        if manual, let host { defaults.set(true,forKey:manualKey(host.id)) }
        defaults.removeObject(forKey:"ssh.lastHost")
        desired = false; invalidate(); attempt = 0; errorText = ""; status = .disconnected
        endBackground()
    }
    private func cancelWorker() {
        generation = UUID(); worker?.cancel(); worker = nil
    }
    private func invalidate() {
        cancelWorker()
        guard let old = remote else { return }
        old.invalidateBindings()
        remote = nil
        // abort uses the separate fd lock. It must not queue behind a blocked read.
        _ = try? CRTransport.run("abort",arguments:[old.owner])
        Task { _ = try? await SSH.shared.run("close",[old.owner]) }
    }
    func networkChanged(available: Bool, signature: String) {
        let previous = networkSignature
        let initial = previous == nil
        let changed = online != available || networkSignature != signature
        online = available; networkSignature = signature
        guard desired, changed else { return }
        if !available { invalidate(); status = .waitingForNetwork; return }
        if initial { return }
        attempt = 0
        if let previous, !previous.isEmpty, previous != signature, remote != nil {
            invalidate()
        }
        schedule(after:0.35)
    }
    func phaseChanged(_ phase: ScenePhase) {
        if phase == .background {
            background = true
            guard desired, backgroundID == .invalid else { return }
            backgroundID = UIApplication.shared.beginBackgroundTask(withName:"完成 SSH 会话同步") { [weak self] in
                self?.suspend()
            }
            if backgroundID == .invalid { suspend() }
        } else if phase == .active {
            guard background || paused else { return }
            endBackground(); background = false; paused = false
            if remote != nil { status = .reconnecting }
            if desired { schedule(after:0) }
        }
    }
    private func endBackground() {
        if backgroundID != .invalid { UIApplication.shared.endBackgroundTask(backgroundID); backgroundID = .invalid }
    }
    func suspend() {
        cancelWorker(); paused = true
        if desired { status = .suspended }
        endBackground()
    }
    func transportLost(_ client: Remote) {
        guard remote === client, desired else { return }
        invalidate(); attempt = 0; schedule(after:0)
    }
    private func schedule(after delay: Double) {
        cancelWorker()
        guard desired, let target = host else { return }
        guard !paused else { status = .suspended; return }
        guard online else { status = .waitingForNetwork; return }
        if remote == nil { status = attempt == 0 && delay == 0 ? .connecting : .reconnecting }
        let stamp = generation
        worker = Task { [weak self] in
            if delay > 0 { do { try await Task.sleep(for:.seconds(delay)) } catch { return } }
            guard let self, generation == stamp, !Task.isCancelled else { return }
            if let current = remote {
                let ok = (try? await SSH.shared.run("keepalive",[current.owner])) == "online"
                guard generation == stamp else { return }
                if ok {
                    status = .connected; attempt = 0; schedule(after:background ? 18 : 15); return
                }
                transportLost(current); return
            }
            let owner = UUID().uuidString
            do {
                do { try await login(target,owner) }
                catch {
                    guard generation == stamp, Self.transportError(error.localizedDescription) else { throw error }
                    try await Task.sleep(for:.milliseconds(450))
                    try await login(target,owner)
                }
                guard generation == stamp, desired else {
                    _ = try? await SSH.shared.run("close",[owner]); return
                }
                let client = Remote(owner:owner,hostID:target.id) { [weak self] failed in
                    self?.transportLost(failed)
                }
                remote = client; attempt = 0; errorText = ""; status = .connected
                AppLog.shared.write("INFO","SSH","已验证主机连接")
                schedule(after:background ? 18 : 15)
            } catch {
                guard generation == stamp else { return }
                errorText = error.localizedDescription
                if !Self.transportError(errorText) {
                    desired = false; status = .disconnected; return
                }
                let delay = Self.delays[min(attempt,Self.delays.count-1)]
                attempt = min(attempt+1,Self.delays.count)
                AppLog.shared.write("WARN","SSH","将在 \\(delay) 秒后重新连接")
                schedule(after:Double(delay))
            }
        }
    }
}
