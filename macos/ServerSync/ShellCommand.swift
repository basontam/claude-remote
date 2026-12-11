import Foundation
import Darwin

final class LockedState<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value

    init(_ value: Value) {
        self.value = value
    }

    func withLock<Result>(_ body: (inout Value) throws -> Result) rethrows -> Result {
        try lock.withLock {
            try body(&value)
        }
    }
}

struct CommandResult: Equatable, Sendable {
    let executable: String
    let arguments: [String]
    let output: String
    let errorOutput: String
    let exitCode: Int32

    var combinedOutput: String {
        [output, errorOutput]
            .filter { !$0.isEmpty }
            .joined(separator: "\n")
    }

    var displayCommand: String {
        ([executable] + arguments).map(Self.shellQuote).joined(separator: " ")
    }

    private static func shellQuote(_ value: String) -> String {
        if value.range(of: #"^[A-Za-z0-9_@%+=:,./~-]+$"#, options: .regularExpression) != nil {
            return value
        }
        return "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}

enum ShellCommandError: LocalizedError, Sendable {
    case timedOut(String)
    case launchFailed(String)

    var errorDescription: String? {
        switch self {
        case .timedOut(let command):
            return "Command timed out: \(command)"
        case .launchFailed(let message):
            return message
        }
    }
}

struct ShellCommand: Sendable {
    func run(_ executable: String, _ arguments: [String], timeout: TimeInterval = 30) async throws -> CommandResult {
        try await runStreaming(executable, arguments, timeout: timeout, onOutput: nil)
    }

    func runStreaming(
        _ executable: String,
        _ arguments: [String],
        timeout: TimeInterval = 30,
        stdoutOnly: Bool = false,
        onOutput: (@Sendable (String) -> Void)?
    ) async throws -> CommandResult {
        try await withCheckedThrowingContinuation { continuation in
            let process = Process()
            let outputPipe = Pipe()
            let errorPipe = Pipe()
            let state = LockedState(CommandExecutionState())

            for handle in [outputPipe.fileHandleForReading, errorPipe.fileHandleForReading] {
                let flags = fcntl(handle.fileDescriptor, F_GETFL)
                _ = fcntl(handle.fileDescriptor, F_SETFL, flags | O_NONBLOCK)
            }

            process.executableURL = URL(fileURLWithPath: executable)
            process.arguments = arguments
            process.standardOutput = outputPipe
            process.standardError = errorPipe

            outputPipe.fileHandleForReading.readabilityHandler = { handle in
                let chunk = state.withLock { state in
                    let data = drainCommandPipe(handle)
                    state.outputData.append(data)
                    return state.outputDecoder.append(data)
                }
                if !chunk.isEmpty { onOutput?(chunk) }
            }

            errorPipe.fileHandleForReading.readabilityHandler = { handle in
                let chunk = state.withLock { state in
                    let data = drainCommandPipe(handle)
                    state.errorData.append(data)
                    return state.errorDecoder.append(data)
                }
                if !stdoutOnly, !chunk.isEmpty { onOutput?(chunk) }
            }

            let resume: @Sendable (Result<CommandResult, any Error>) -> Void = { result in
                let shouldResume = state.withLock { state in
                    guard !state.didResume else { return false }
                    state.didResume = true
                    return true
                }
                if shouldResume {
                    continuation.resume(with: result)
                }
            }

            process.terminationHandler = { finishedProcess in
                outputPipe.fileHandleForReading.readabilityHandler = nil
                errorPipe.fileHandleForReading.readabilityHandler = nil

                let (output, errorOutput) = state.withLock { state in
                    state.outputData.append(drainCommandPipe(outputPipe.fileHandleForReading))
                    state.errorData.append(drainCommandPipe(errorPipe.fileHandleForReading))
                    return (
                        String(decoding: state.outputData, as: UTF8.self),
                        String(decoding: state.errorData, as: UTF8.self)
                    )
                }

                let result = CommandResult(
                    executable: executable,
                    arguments: arguments,
                    output: output.trimmingCharacters(in: .newlines),
                    errorOutput: errorOutput.trimmingCharacters(in: .whitespacesAndNewlines),
                    exitCode: finishedProcess.terminationStatus
                )
                guard !state.withLock({ $0.isStopping }) else { return }
                resume(.success(result))
            }

            do {
                try process.run()
                let identity = CommandProcessIdentity(pid: process.processIdentifier)
                DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                    let shouldStop = state.withLock { state in
                        guard !state.didResume, !state.isStopping else { return false }
                        state.isStopping = true
                        return true
                    }
                    guard shouldStop else { return }
                    let owned = identity?.ownedTree() ?? []
                    for child in owned.reversed() { child.signal(SIGTERM) }
                    let command = ([executable] + arguments).joined(separator: " ")
                    DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) {
                        for child in owned.reversed() { child.signal(SIGKILL) }
                        outputPipe.fileHandleForReading.readabilityHandler = nil
                        errorPipe.fileHandleForReading.readabilityHandler = nil
                        resume(.failure(ShellCommandError.timedOut(command)))
                    }
                }
            } catch {
                resume(.failure(ShellCommandError.launchFailed(error.localizedDescription)))
            }
        }
    }
}

private struct CommandExecutionState {
    var outputData = Data()
    var errorData = Data()
    var didResume = false
    var isStopping = false
    var outputDecoder = CommandOutputDecoder()
    var errorDecoder = CommandOutputDecoder()
}

// A descendant can retain stdout after the direct child exits. Never block the
// termination callback waiting for that descendant to close its inherited pipe.
private func drainCommandPipe(_ handle: FileHandle) -> Data {
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 65_536)
    while data.count < 1_048_576 {
        let count = Darwin.read(handle.fileDescriptor, &buffer, buffer.count)
        if count > 0 { data.append(contentsOf: buffer.prefix(count)) }
        else if count < 0 && errno == EINTR { continue }
        else { break }
    }
    return data
}

private struct CommandProcessIdentity: Sendable {
    let pid: pid_t
    let parent: pid_t
    let startedSeconds: UInt64
    let startedMicroseconds: UInt64

    init?(pid: pid_t) {
        guard pid > 1 else { return nil }
        var info = proc_bsdinfo()
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout.size(ofValue: info))) > 0 else { return nil }
        self.pid = pid
        parent = pid_t(info.pbi_ppid)
        startedSeconds = info.pbi_start_tvsec
        startedMicroseconds = info.pbi_start_tvusec
    }

    private var isSameProcess: Bool {
        guard let current = Self(pid: pid) else { return false }
        return current.startedSeconds == startedSeconds && current.startedMicroseconds == startedMicroseconds
    }

    func signal(_ signal: Int32) {
        guard isSameProcess else { return }
        _ = Darwin.kill(pid, signal)
    }

    func ownedTree() -> [Self] {
        guard isSameProcess else { return [] }
        var result = [self]
        var index = 0
        while index < result.count && result.count < 512 {
            let owner = result[index]
            index += 1
            guard owner.isSameProcess else { continue }
            var pids = [pid_t](repeating: 0, count: 4096)
            let bytes = pids.withUnsafeMutableBytes {
                proc_listpids(UInt32(PROC_PPID_ONLY), UInt32(owner.pid), $0.baseAddress, Int32($0.count))
            }
            guard bytes > 0 else { continue }
            for pid in pids.prefix(Int(bytes) / MemoryLayout<pid_t>.size) {
                if let child = Self(pid: pid), child.parent == owner.pid {
                    result.append(child)
                }
            }
        }
        return result
    }
}

// The Electron cancel button signals the same request-local file as the sync engine.
func watchCancellation(_ path: String) -> DispatchSourceTimer {
    let timer = DispatchSource.makeTimerSource(queue: .global())
    timer.schedule(deadline: .now(), repeating: .milliseconds(150))
    timer.setEventHandler {
        guard FileManager.default.fileExists(atPath: path) else { return }
        for child in (CommandProcessIdentity(pid: getpid())?.ownedTree() ?? []).reversed() where child.pid != getpid() {
            child.signal(SIGKILL)
        }
        FileHandle.standardError.write(Data("操作已取消\n".utf8))
        _exit(1)
    }
    timer.resume()
    return timer
}

struct CommandOutputDecoder {
    private var pending = Data()

    mutating func append(_ data: Data) -> String {
        pending.append(data)
        let bytes = Array(pending)
        var end = bytes.count
        // Pipe reads can split a UTF-8 scalar. Retain only its incomplete suffix.
        if let start = bytes.indices.reversed().first(where: { bytes[$0] & 0xC0 != 0x80 }) {
            let lead = bytes[start]
            let length = (0xC2...0xDF).contains(lead) ? 2
                : (0xE0...0xEF).contains(lead) ? 3
                : (0xF0...0xF4).contains(lead) ? 4 : 1
            if bytes.count - start < length { end = start }
        }
        let text = String(decoding: bytes.prefix(end), as: UTF8.self)
        pending = Data(bytes.suffix(bytes.count - end))
        return text
    }
}

func expandedPath(_ path: String) -> String {
    (path as NSString).expandingTildeInPath
}

func terminalShellQuote(_ value: String) -> String {
    "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

func sshKeepAliveArguments() -> [String] {
    var options = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]
    if let socket = ProcessInfo.processInfo.environment["SERVER_SYNC_REQUEST_SOCKET"] {
        options += ["-o", "ControlMaster=auto", "-o", "ControlPersist=15", "-o", "ControlPath=" + socket]
    }
    return options + [
        "-o", "ServerAliveInterval=30",
        "-o", "ServerAliveCountMax=12",
        "-o", "TCPKeepAlive=yes"
    ]
}

func sshArguments(
    host: String,
    remoteCommand: String,
    batchMode: Bool = false,
    connectTimeout: Int? = nil
) -> [String] {
    var args: [String] = []
    if batchMode {
        args.append(contentsOf: ["-o", "BatchMode=yes"])
    }
    if let connectTimeout {
        args.append(contentsOf: ["-o", "ConnectTimeout=\(connectTimeout)"])
    }
    args.append(contentsOf: sshKeepAliveArguments())
    args.append(contentsOf: [host, remoteCommand])
    return args
}

func sshCommandPrefix(host: String, forceTTY: Bool = false) -> String {
    let tty = forceTTY ? ["-t"] : []
    return (["ssh"] + tty + sshKeepAliveArguments() + [terminalShellQuote(host)])
        .joined(separator: " ")
}

func rsyncSSHCommand() -> String {
    (["ssh"] + sshKeepAliveArguments()).joined(separator: " ")
}

func terminalResetAfterInteractiveCommand(_ command: String) -> String {
    let reset = "printf '\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1006l\\033[?1015l\\033[?2004l'; stty sane 2>/dev/null; printf '\\n'"
    return "(\(command)); status=$?; \(reset); exit $status"
}

func appleScriptStringLiteral(_ value: String) -> String {
    "\"" + value
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"") + "\""
}
