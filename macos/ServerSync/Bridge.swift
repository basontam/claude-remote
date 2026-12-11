// JSON-lines adapter for the ServerSync Swift services (upstream revision d419566).
import Foundation

private struct Request: Decodable {
    let operation: String
    let host: String
    let local: String
    let remote: String
    let upload: Bool
    let stage: String?
    let rules: [String]?
    let cancelPath: String?
    let list: String?
    let identity: String?
    let approvedPaths: [String]?
    let incremental: Bool
    let socket: String?
}

@main
private enum Bridge {
    static func emit(_ data: [String: Any]) {
        guard var line = try? JSONSerialization.data(withJSONObject: data) else { return }
        line.append(10)
        FileHandle.standardOutput.write(line)
    }

    static func main() async {
        do {
            let request = try JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
            if let path = request.socket { setenv("SERVER_SYNC_REQUEST_SOCKET", path, 1) }
            let cancellation = request.cancelPath.map(watchCancellation)
            defer { cancellation?.cancel() }
            let workspace = Workspace(name: request.host, sshHost: request.host, localPath: request.local,
                                      remotePath: request.remote, claudeCommand: "", excludeRules: request.rules ?? Workspace.defaultExcludes + ["Thumbs.db", "desktop.ini", ".serversync-trash", ".serversync-tmp-*", ".serversync-manifest.jsonl"])
            let service = RsyncService()
            if request.operation == "preview" || request.operation == "manual" {
                // openrsync otherwise mixes escaped and raw UTF-8 bytes in file names.
                setenv("LC_ALL", "C", 1)
                let direction: SyncDirection = request.upload ? .upload : .download
                let approved = request.approvedPaths ?? []
                let review: SensitiveFileReview = request.operation == "preview" ? .pending :
                    (approved.isEmpty ? .skip : .allowOnce(approved))
                let preview = try await service.preview(direction: direction, workspace: workspace,
                    localPath: request.local, remotePath: request.remote, workspaceName: workspace.name, sensitiveReview: review)
                guard preview.isSuccess else { throw AutomaticDownloadError.command(preview.output) }
                if request.operation == "preview" {
                    let lines = SyncOutput.changeLines(in: preview.output).map(SensitiveFileRules.decodedRsyncPath)
                    emit(["listing": true, "added": preview.addedCount, "updated": preview.changedCount,
                          "deleted": preview.deletedCount, "lines": lines, "sensitive": preview.sensitiveMatches,
                          "warnings": preview.warnings])
                    return
                }
                if preview.itemCount == 0 {
                    emit(["items": 0, "warnings": preview.warnings])
                    return
                }
                let result = try await service.execute(direction: direction, workspace: workspace,
                    localPath: request.local, remotePath: request.remote, workspaceName: workspace.name,
                    sensitiveReview: review, expectedCount: preview.itemCount) { update in
                    emit(["phase": "Transferring", "message": SensitiveFileRules.decodedRsyncPath(update.currentFile),
                          "completedItems": update.completedCount, "totalItems": preview.itemCount])
                }
                guard result.isSuccess else { throw AutomaticDownloadError.command(result.output) }
                emit(["items": preview.itemCount, "warnings": result.warnings])
                return
            }
            guard let stage = request.stage else { throw AutomaticDownloadError.command("缺少独立暂存目录") }
            if request.operation == "archive" {
                let listing = LockedState((tail: "", count: 0, last: Date.distantPast))
                let result = try await service.downloadArchive(direction: .download, workspace: workspace, localPath: stage,
                    remotePath: request.remote, workspaceName: workspace.name, expectedCount: 0, staged: true) { update in
                    listing.withLock { state in
                        state.tail += update.output
                        let rows = state.tail.components(separatedBy: "\n")
                        state.tail = rows.last ?? ""
                        for row in rows.dropLast() where row.hasPrefix("x ") {
                            state.count += 1
                            if Date().timeIntervalSince(state.last) >= 0.25 {
                                emit(["entries": state.count, "file": String(row.dropFirst(2))])
                                state.last = Date()
                            }
                        }
                    }
                }
                guard result.isSuccess else { throw AutomaticDownloadError.command(result.output) }
                emit(["ok": true])
                return
            }
            guard let list = request.list else { throw AutomaticDownloadError.command("缺少已确认的传输清单") }
            let manifest = URL(fileURLWithPath: list)
            let paths = try String(contentsOf: manifest, encoding: .utf8).split(separator: "\0").map(String.init)
            guard paths.allSatisfy(SensitiveFileRules.isSafeRelativePath) else { throw AutomaticDownloadError.unsafePath(list) }
            if request.operation == "automatic" {
                let receiver = URL(fileURLWithPath: stage)
                let automatic = AutomaticDownloadService(support: receiver)
                let verified = try await automatic.downloadVerified(workspace, into: receiver, list: manifest, confirmed: true)
                guard Set(paths) == verified else { throw AutomaticDownloadError.command("自动下载期间来源发生变化，将重新检查") }
            } else if request.operation == "transfer" {
                let root = request.upload ? stage : request.remote
                var server = "cd " + terminalShellQuote(root) + " && "
                if request.upload {
                    guard let identity = request.identity, !identity.isEmpty else {
                        throw AutomaticDownloadError.command("缺少上传目录身份")
                    }
                    server += #"test "$(stat -c '%d:%i' .)" = "# + terminalShellQuote(identity) + " && "
                }
                var args = ["-dptzR", "--from0", "--files-from=" + list, "--itemize-changes", "--progress",
                            "-e", rsyncSSHCommand(), "--rsync-path=" + server + "exec rsync"]
                if request.incremental { args += ["--checksum", "--copy-dest=.."] }
                let local = (request.upload ? request.local : stage) + "/"
                let remote = request.host + ":./"
                args += ["--", request.upload ? local : remote, request.upload ? remote : local]
                let meter = LockedState((file: "", previous: Int64(0), current: Int64(0)))
                let result = try await service.runRsyncWithProgress(args: args, expectedCount: paths.count) { update in
                    let bytes = meter.withLock { state in
                        if update.currentFile != state.file {
                            state.previous += state.current
                            state.current = 0
                            state.file = update.currentFile
                        }
                        if let value = update.transferDetail?.split(separator: " ").first,
                           let count = Int64(value.replacingOccurrences(of: ",", with: "")) {
                            state.current = max(state.current, count)
                        }
                        return state.previous + state.current
                    }
                    emit(["file": update.currentFile, "done": bytes])
                }
                guard result.exitCode == 0 else { throw AutomaticDownloadError.command(result.combinedOutput) }
            } else { throw AutomaticDownloadError.command("未知同步操作") }
            emit(["ok": true])
        } catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }
}
