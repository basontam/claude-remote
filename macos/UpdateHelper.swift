import AppKit
import Darwin

// The running app launches this helper only after validating and staging the update.
// Register for that exact process's exit before acknowledging the handoff.
func failure(_ message: String) -> NSError {
    NSError(domain: "Claude Remote Update", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

func inode(_ url: URL) throws -> ino_t {
    var info = stat()
    guard lstat(url.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR else {
        throw failure("应用目录已改变")
    }
    return info.st_ino
}

func exchange(_ first: URL, _ second: URL) throws {
    guard renameatx_np(AT_FDCWD, first.path, AT_FDCWD, second.path, UInt32(RENAME_SWAP)) == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}

// Keep ownership of the launched PID until waitpid reports its exit. An unreaped
// child PID cannot be reused, including between the timeout check and SIGKILL.
func startApp(_ bundle: URL, environment additions: [String: String]) throws -> pid_t {
    let executable = bundle.appendingPathComponent("Contents/MacOS/Claude Remote").path
    var actions: posix_spawn_file_actions_t?
    guard posix_spawn_file_actions_init(&actions) == 0 else { throw failure("无法启动应用") }
    defer { posix_spawn_file_actions_destroy(&actions) }
    for (fd, mode) in [(STDIN_FILENO, O_RDONLY), (STDOUT_FILENO, O_WRONLY), (STDERR_FILENO, O_WRONLY)] {
        guard posix_spawn_file_actions_addopen(&actions, fd, "/dev/null", mode, 0) == 0 else { throw failure("无法准备启动进程") }
    }
    let environment = ProcessInfo.processInfo.environment.merging(additions) { _, new in new }
    var argv = [strdup(executable), nil]
    var envp = environment.map { strdup($0.key + "=" + $0.value) } + [nil]
    defer { argv.forEach { free($0) }; envp.forEach { free($0) } }
    var pid: pid_t = 0
    let status = posix_spawn(&pid, executable, &actions, nil, &argv, &envp)
    guard status == 0 else { throw POSIXError(POSIXErrorCode(rawValue: status) ?? .EIO) }
    return pid
}

func waitForChild(_ pid: pid_t, blocking: Bool) -> pid_t {
    var status: Int32 = 0
    var result: pid_t
    repeat { result = waitpid(pid, &status, blocking ? 0 : WNOHANG) } while result == -1 && errno == EINTR
    return result
}

struct UnconfirmedExit: Error {}

func launchAndCheck(_ bundle: URL, stage: URL) throws {
    let marker = stage.appendingPathComponent("ready-" + UUID().uuidString)
    let pid = try startApp(bundle, environment: ["CLAUDE_REMOTE_UPDATE_ACK": marker.path])
    let clock = ProcessInfo.processInfo
    let deadline = clock.systemUptime + 60
    var acknowledged: TimeInterval?
    while true {
        let state = waitForChild(pid, blocking: false)
        if state == pid { throw failure("新版在确认启动完成前退出") }
        guard state == 0 else { throw UnconfirmedExit() }
        let now = clock.systemUptime
        if let since = acknowledged, now - since >= 1 { return }
        if acknowledged == nil, (try? String(contentsOf: marker, encoding: .utf8)) == String(pid) {
            acknowledged = now
        }
        if now >= deadline {
            guard kill(pid, SIGKILL) == 0 || errno == ESRCH else { throw UnconfirmedExit() }
            guard waitForChild(pid, blocking: true) == pid else { throw UnconfirmedExit() }
            throw failure("新版启动后未报告就绪")
        }
        Thread.sleep(forTimeInterval: 0.15)
    }
}

func appIsRunning(_ bundle: URL, excluding exited: pid_t) -> Bool {
    NSRunningApplication.runningApplications(withBundleIdentifier: "com.ttmux.app").contains {
        let pid = $0.processIdentifier
        return pid > 1 && pid != exited && !$0.isTerminated && (kill(pid, 0) == 0 || errno == EPERM)
            && $0.bundleURL?.resolvingSymlinksInPath().path == bundle.resolvingSymlinksInPath().path
    }
}

func report(_ message: String) {
    let alert = NSAlert()
    alert.messageText = "Claude Remote 更新失败"
    alert.informativeText = message
    alert.addButton(withTitle: "好")
    NSApplication.shared.setActivationPolicy(.accessory)
    alert.runModal()
}

func install() throws {
    let args = CommandLine.arguments
    guard args.count == 3, let parent = pid_t(args[1]), parent > 1, getppid() == parent else {
        throw failure("旧版程序已经退出")
    }
    let target = URL(fileURLWithPath: args[0]).standardizedFileURL
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let stage = URL(fileURLWithPath: args[2]).standardizedFileURL
    guard target.pathExtension == "app", stage.lastPathComponent.hasPrefix(".claude-remote-update-"),
          stage.deletingLastPathComponent().path == target.deletingLastPathComponent().path else {
        throw failure("无效的更新位置")
    }
    let candidate = stage.appendingPathComponent("Claude Remote.app")
    let originalID = try inode(target), candidateID = try inode(candidate)
    let queue = kqueue()
    guard queue >= 0 else { throw failure("无法等待旧版程序退出") }
    defer { close(queue) }
    var event = kevent(ident: UInt(parent), filter: Int16(EVFILT_PROC), flags: UInt16(EV_ADD | EV_ONESHOT),
                       fflags: UInt32(NOTE_EXIT), data: 0, udata: nil)
    guard kevent(queue, &event, 1, nil, 0, nil) == 0 else { throw failure("无法监控旧版程序") }

    var timeout = timespec(tv_sec: 120, tv_nsec: 0)
    print("READY")
    fflush(stdout)
    // A cancelled quit must never install over a running process.
    let count = kevent(queue, nil, 0, &event, 1, &timeout)
    guard count == 1, event.fflags & UInt32(NOTE_EXIT) != 0 else {
        try? FileManager.default.removeItem(at: stage)
        return
    }

    var mayCleanStage = true
    defer { if mayCleanStage { try? FileManager.default.removeItem(at: stage) } }
    do {
        guard !appIsRunning(target, excluding: parent), try inode(target) == originalID, try inode(candidate) == candidateID else {
            throw failure("等待退出时应用目录已改变")
        }
        try exchange(target, candidate)
        do {
            try launchAndCheck(target, stage: stage)
        } catch {
            // Retain the original bundle if an external replacement prevents rollback.
            mayCleanStage = false
            guard !(error is UnconfirmedExit), !appIsRunning(target, excluding: parent), try inode(target) == candidateID, try inode(candidate) == originalID else {
                throw failure("应用目录已改变，原版本保存在 " + candidate.path)
            }
            try exchange(target, candidate)
            mayCleanStage = true
            throw error
        }
    } catch {
        if (try? inode(target)) == originalID, !appIsRunning(target, excluding: parent),
           (try? startApp(target, environment: ["CLAUDE_REMOTE_UPDATE_RECOVERED": "1"])) != nil { return }
        report(error.localizedDescription + (mayCleanStage ? "" : "\n可从这里找回旧版：" + candidate.path))
    }
}

do { try install() }
catch { fputs(error.localizedDescription + "\n", stderr); exit(1) }
