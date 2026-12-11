import Foundation

// Shared across service instances, so no two writers can remove each other's temporary files.
final class SyncExecutionGate: Sendable {
    private let activeID = LockedState<UUID?>(nil)

    func begin() throws -> UUID {
        try activeID.withLock { active in
            guard active == nil else { throw SyncExecutionError.alreadyRunning }
            let id = UUID()
            active = id
            return id
        }
    }

    func end(_ id: UUID) {
        activeID.withLock { active in
            if active == id { active = nil }
        }
    }
}

enum SyncExecutionError: LocalizedError {
    case alreadyRunning

    var errorDescription: String? {
        "A sync is already running. Wait for it to finish before starting another transfer."
    }
}

final class RsyncService: Sendable {
    static let executionGate = SyncExecutionGate()
    private let shell = ShellCommand()
    private let syncTimeout: TimeInterval = 1800

    func preview(direction: SyncDirection, workspace: Workspace) async throws -> SyncResult {
        try await run(
            direction: direction,
            workspace: workspace,
            localPath: expandedPath(workspace.localPath),
            remotePath: workspace.remotePath,
            workspaceName: workspace.name,
            dryRun: true
        )
    }

    func execute(direction: SyncDirection, workspace: Workspace) async throws -> SyncResult {
        try await run(
            direction: direction,
            workspace: workspace,
            localPath: expandedPath(workspace.localPath),
            remotePath: workspace.remotePath,
            workspaceName: workspace.name,
            dryRun: false,
            sensitiveReview: .skip,
            expectedCount: 0,
            progress: nil
        )
    }

    func preview(
        direction: SyncDirection,
        workspace: Workspace,
        localPath: String,
        remotePath: String,
        workspaceName: String,
        sensitiveReview: SensitiveFileReview = .pending
    ) async throws -> SyncResult {
        try await run(
            direction: direction,
            workspace: workspace,
            localPath: localPath,
            remotePath: remotePath,
            workspaceName: workspaceName,
            dryRun: true,
            sensitiveReview: sensitiveReview
        )
    }

    func execute(
        direction: SyncDirection,
        workspace: Workspace,
        localPath: String,
        remotePath: String,
        workspaceName: String,
        sensitiveReview: SensitiveFileReview = .skip,
        expectedCount: Int = 0,
        progress: (@Sendable (SyncProgressUpdate) -> Void)? = nil
    ) async throws -> SyncResult {
        try await run(
            direction: direction,
            workspace: workspace,
            localPath: localPath,
            remotePath: remotePath,
            workspaceName: workspaceName,
            dryRun: false,
            sensitiveReview: sensitiveReview,
            expectedCount: expectedCount,
            progress: progress
        )
    }

    private func run(
        direction: SyncDirection,
        workspace: Workspace,
        localPath: String,
        remotePath: String,
        workspaceName: String,
        dryRun: Bool,
        sensitiveReview: SensitiveFileReview = .pending,
        expectedCount: Int = 0,
        progress: (@Sendable (SyncProgressUpdate) -> Void)? = nil
    ) async throws -> SyncResult {
        let executionID = dryRun ? nil : try Self.executionGate.begin()
        defer {
            if let executionID { Self.executionGate.end(executionID) }
        }
        try Task.checkCancellation()
        let activeReview: SensitiveFileReview
        if !dryRun, case .pending = sensitiveReview {
            activeReview = .skip
        } else {
            activeReview = sensitiveReview
        }
        var args = ["-az", "--delete", "--itemize-changes", "-e", rsyncSSHCommand()]
        if dryRun {
            args.append("-n")
        } else {
            args.append("--progress")
        }

        for rule in workspace.excludeRules + [".serversync-recovery", ".serversync-incoming-*"] where !rule.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args.append(contentsOf: ["--exclude", rule])
        }
        args.append(contentsOf: activeReview.rsyncArguments)

        let local = expandedPath(localPath).withTrailingSlash
        let remote = "\(workspace.sshHost):\(terminalShellQuote(remotePath.withTrailingSlash))"

        if direction == .upload {
            let mkdirResult = try await shell.run(
                "/usr/bin/ssh",
                sshArguments(
                    host: workspace.sshHost,
                    remoteCommand: "mkdir -p \(terminalShellQuote(remotePath))"
                ),
                timeout: 20
            )
            guard mkdirResult.exitCode == 0 else {
                return SyncResult(
                    direction: direction,
                    workspaceName: workspaceName,
                    localPath: localPath,
                    remotePath: remotePath,
                    command: mkdirResult.displayCommand,
                    output: mkdirResult.combinedOutput,
                    exitCode: mkdirResult.exitCode,
                    addedCount: 0,
                    changedCount: 0,
                    deletedCount: 0,
                    skippedCount: 0,
                    sensitiveMatches: [],
                    workspaceID: workspace.id,
                    sshHost: workspace.sshHost
                )
            }
        } else {
            try FileManager.default.createDirectory(
                atPath: local,
                withIntermediateDirectories: true
            )
            if !dryRun, activeReview.approvedPaths.isEmpty,
               try isEmptyDownloadTarget(localPath: localPath) {
                return try await downloadArchive(
                    direction: direction,
                    workspace: workspace,
                    localPath: localPath,
                    remotePath: remotePath,
                    workspaceName: workspaceName,
                    expectedCount: expectedCount,
                    progress: progress
                )
            }
        }

        switch direction {
        case .upload:
            args.append(contentsOf: [local, remote])
        case .download:
            args.append(contentsOf: [remote, local])
        }

        let result: CommandResult
        if let progress, !dryRun {
            result = try await runRsyncWithProgress(args: args, expectedCount: expectedCount, progress: progress)
        } else {
            result = try await shell.run("/usr/bin/rsync", args, timeout: syncTimeout)
        }
        let summary = SyncOutput.counts(in: result.combinedOutput)

        return SyncResult(
            direction: direction,
            workspaceName: workspaceName,
            localPath: localPath,
            remotePath: remotePath,
            command: result.displayCommand,
            output: result.combinedOutput,
            exitCode: result.exitCode,
            addedCount: summary.added,
            changedCount: summary.changed,
            deletedCount: summary.deleted,
            skippedCount: 0,
            sensitiveMatches: dryRun ? SensitiveFileRules.paths(in: result.output) : [],
            workspaceID: workspace.id,
            sshHost: workspace.sshHost
        )
    }

    func runRsyncWithProgress(
        args: [String],
        expectedCount: Int,
        progress: @escaping @Sendable (SyncProgressUpdate) -> Void
    ) async throws -> CommandResult {
        let state = LockedState(RsyncProgressState())

        let result = try await shell.runStreaming("/usr/bin/rsync", args, timeout: syncTimeout) { chunk in
            let updates = state.withLock { state in
                state.buffer += chunk.replacingOccurrences(of: "\r", with: "\n")
                let parts = state.buffer.components(separatedBy: "\n")
                state.buffer = parts.last ?? ""
                var updates: [SyncProgressUpdate] = []

                for line in parts.dropLast() {
                    if let detail = RsyncTransferProgress.detail(from: line) {
                        updates.append(SyncProgressUpdate(currentFile: state.currentFile,
                            completedCount: state.completed, output: state.outputTail,
                            transferDetail: detail))
                        continue
                    }
                    guard let currentFile = self.progressFileName(from: line) else { continue }
                    state.currentFile = currentFile
                    state.completed += 1
                    state.outputTail = self.appendTail(line, to: state.outputTail)
                    updates.append(
                        SyncProgressUpdate(
                            currentFile: currentFile,
                            completedCount: state.completed,
                            output: state.outputTail
                        )
                    )
                }
                return updates
            }
            for update in updates {
                progress(update)
            }
        }

        let finalUpdate = state.withLock { state -> SyncProgressUpdate? in
            let remainingLine = state.buffer.trimmingCharacters(in: .whitespacesAndNewlines)
            if !remainingLine.isEmpty, let currentFile = progressFileName(from: remainingLine) {
                state.completed += 1
                state.outputTail = appendTail(remainingLine, to: state.outputTail)
                return SyncProgressUpdate(
                    currentFile: currentFile,
                    completedCount: state.completed,
                    output: state.outputTail
                )
            }
            return nil
        }
        if let finalUpdate {
            progress(finalUpdate)
        }

        return result
    }

    private func progressFileName(from line: String) -> String? {
        guard let trimmed = SyncOutput.changeLines(in: line).first else { return nil }
        if trimmed.hasPrefix("*deleting") {
            return trimmed.replacingOccurrences(of: "*deleting ", with: "")
        }

        return trimmed.split(separator: " ", maxSplits: 1).last.map(String.init)
    }

    private func appendTail(_ line: String, to output: String) -> String {
        let lines = (output.split(separator: "\n").map(String.init) + [line]).suffix(80)
        return lines.joined(separator: "\n")
    }

    private func isEmptyDownloadTarget(localPath: String) throws -> Bool {
        let path = expandedPath(localPath)
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory), isDirectory.boolValue else {
            throw RsyncServiceError.localTargetIsNotDirectory(path)
        }

        do {
            return try FileManager.default.contentsOfDirectory(atPath: path).isEmpty
        } catch {
            throw RsyncServiceError.localTargetIsUnreadable(path, error.localizedDescription)
        }
    }

    func downloadArchive(
        direction: SyncDirection,
        workspace: Workspace,
        localPath: String,
        remotePath: String,
        workspaceName: String,
        expectedCount: Int,
        staged: Bool = false,
        progress: (@Sendable (SyncProgressUpdate) -> Void)?
    ) async throws -> SyncResult {
        let local = expandedPath(localPath)
        try FileManager.default.createDirectory(
            atPath: local,
            withIntermediateDirectories: true
        )

        let pipeline: String
        if staged {
            let rules = workspace.excludeRules + Workspace.sensitivePatterns + [".serversync-recovery", ".serversync-incoming-*"]
            let excluded = rules.map { "-name " + terminalShellQuote($0) }.joined(separator: " -o ")
            // The shared conflict policy excludes links and special files. Do not extract them
            // even transiently when copying into the private same-volume staging directory.
            let find = #"find . -mindepth 1 -xdev \("# + " " + excluded + #" \) -prune -o \( -type f -o -type d \) -print0"#
            let archive = "set -o pipefail; cd " + terminalShellQuote(remotePath) + " && " + find
                + " | tar --no-recursion --hard-dereference --null -T - -czf -"
            let command = "bash -c " + terminalShellQuote(archive)
            // A bulk stream gets its own SSH transport so it does not compete with
            // project-lock keepalives on the metadata control socket.
            let ssh = (["/usr/bin/ssh", "-S", "none", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                        "-o", "ServerAliveInterval=30", "--", workspace.sshHost, command])
                .map(terminalShellQuote).joined(separator: " ")
            pipeline = ssh + " | /usr/bin/tar -xvzf - -C " + terminalShellQuote(local)
        } else {
            let excludes = (workspace.excludeRules + Workspace.sensitivePatterns + [".serversync-recovery", ".serversync-incoming-*"])
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .map { "--exclude=\(terminalShellQuote($0))" }
                .joined(separator: " ")
            let remoteCommand = "cd \(terminalShellQuote(remotePath)) && tar -czf - \(excludes) ."
            let sshCommand = (["ssh"] + sshKeepAliveArguments() + [
                terminalShellQuote(workspace.sshHost),
                terminalShellQuote(remoteCommand)
            ]).joined(separator: " ")
            pipeline = "mkdir -p \(terminalShellQuote(local)) && \(sshCommand) | tar -xzf - -C \(terminalShellQuote(local))"
        }
        progress?(
            SyncProgressUpdate(
                currentFile: "Creating compressed archive...",
                completedCount: 0,
                output: "Creating compressed archive..."
            )
        )
        let result = try await shell.runStreaming("/bin/bash", ["-o", "pipefail", "-c", pipeline], timeout: syncTimeout) { chunk in
            progress?(
                SyncProgressUpdate(
                    currentFile: "Transferring archive...",
                    completedCount: 0,
                    output: chunk
                )
            )
        }
        let output = result.exitCode == 0
            ? "Compressed download to the empty local target completed.\n\nFuture downloads will use rsync and only transfer changed files.\n" + result.combinedOutput
            : result.combinedOutput

        return SyncResult(
            direction: direction,
            workspaceName: workspaceName,
            localPath: localPath,
            remotePath: remotePath,
            command: pipeline,
            output: output,
            exitCode: result.exitCode,
            addedCount: 0,
            changedCount: 0,
            deletedCount: 0,
            skippedCount: 0,
            sensitiveMatches: [],
            workspaceID: workspace.id,
            sshHost: workspace.sshHost
        )
    }
}

private struct RsyncProgressState {
    var buffer = ""
    var completed = 0
    var outputTail = ""
    var currentFile = ""
}

private enum RsyncServiceError: LocalizedError, Sendable {
    case localTargetIsNotDirectory(String)
    case localTargetIsUnreadable(String, String)

    var errorDescription: String? {
        switch self {
        case .localTargetIsNotDirectory(let path):
            return "The local sync target is not a directory: \(path)"
        case .localTargetIsUnreadable(let path, let reason):
            return "The local sync target cannot be read: \(path)\n\(reason)"
        }
    }
}

private extension String {
    var withTrailingSlash: String {
        hasSuffix("/") ? self : self + "/"
    }
}
