import Foundation
import CryptoKit
import Darwin

struct AutomaticDownloadEntry: Sendable {
    let path: String
    let kind: Character
    let changed: Bool
    let contentMatches: Bool

    static func parse(_ output: String) -> [Self] {
        output.split(separator: "\n").compactMap { line in
            let characters = Array(line)
            guard characters.count > 10, "<>ch.".contains(characters[0]),
                  "fdL".contains(characters[1]) else { return nil }
            let width = characters[9] == " " ? 9 : 11
            guard characters.count > width, characters[width] == " " else { return nil }
            let prefix = characters[2..<width]
            var path = SensitiveFileRules.decodedRsyncPath(String(characters[(width + 1)...]))
            if characters[1] == "L" { path = path.components(separatedBy: " -> ")[0] }
            if path.hasSuffix("/") { path.removeLast() }
            guard SensitiveFileRules.isSafeRelativePath(path) else { return nil }
            return Self(path: path, kind: characters[1],
                changed: characters[0] != "." || prefix.contains { $0 != "." && $0 != " " },
                contentMatches: characters[0] == "." && characters[1] == "f")
        }
    }
}

struct AutomaticDownloadPlan: Sendable {
    let workspace: Workspace
    let key: String
    let candidates: [String: String] // Empty hash means a file has never existed locally.
    let issues: [String]
    var missingLocally: [String] = []

    func restoring(_ path: String) throws -> Self {
        guard missingLocally.contains(path), SensitiveFileRules.isSafeRelativePath(path) else {
            throw AutomaticDownloadError.command("This file no longer needs restoration. Refresh the review.")
        }
        return Self(workspace: workspace, key: key, candidates: [path: ""], issues: [])
    }
}

struct AutomaticDownloadOutcome: Sendable {
    var downloaded: [String] = []
    var issues: [String] = []
}

struct StagedAutomaticDownload: Sendable {
    let plan: AutomaticDownloadPlan
    let transaction: URL
    let verifiedPaths: Set<String>

    var files: URL { transaction.appendingPathComponent("files", isDirectory: true) }

    func discard() { try? FileManager.default.removeItem(at: transaction) }
}

enum AutomaticDownloadError: LocalizedError {
    case unsafePath(String)
    case command(String)
    var errorDescription: String? {
        switch self {
        case .unsafePath(let path): return "Automatic download preserved an unsafe or unavailable path: \(path)"
        case .command(let message): return message
        }
    }
}

// No remote writes, directory deletion, or Claude/session commands exist in this transport.
actor AutomaticDownloadService {
    private let support: URL
    private let shell = ShellCommand()
    private var baselines: [String: [String: String]] = [:]
    private var rounds: [String: Int] = [:]

    init(support: URL) { self.support = support.resolvingSymlinksInPath() }

    static func key(for workspace: Workspace) -> String {
        let identity = [workspace.id.uuidString, workspace.sshHost,
            expandedPath(workspace.localPath), workspace.remotePath,
            workspace.excludeRules.joined(separator: "\0")].joined(separator: "\n")
        return SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    func scan(_ workspace: Workspace, localSource: URL? = nil) async throws -> AutomaticDownloadPlan {
        try Task.checkCancellation()
        let root = URL(fileURLWithPath: expandedPath(workspace.localPath)).standardizedFileURL
        guard root.path != "/", root.path != FileManager.default.homeDirectoryForCurrentUser.path,
              !workspace.remotePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw AutomaticDownloadError.unsafePath(root.path)
        }
        let key = Self.key(for: workspace)
        var baseline = try load(key)
        // Stop tracking newly excluded generated files without deleting their local copies.
        baseline = baseline.filter { !Self.isGeneratedNoise($0.key) }
        try Self.requireDirectory(root)
        let existing = try FileManager.default.contentsOfDirectory(atPath: root.path).filter {
            ![".git", ".DS_Store", ".serversync-recovery"].contains($0) && !$0.hasPrefix(".serversync-incoming-")
        }
        guard !existing.isEmpty else {
            throw AutomaticDownloadError.command("Automatic download skipped: the local folder is empty. Complete a manual download first: \(root.path)")
        }
        let round = rounds[key, default: 0]
        let checksum = round > 0 && round % 6 == 0
        rounds[key, default: 0] += 1
        var entries = try await compare(workspace, destination: root, checksum: checksum, localSource: localSource)

        // Learn only equality confirmed against the source, never assume an existing local
        // file is disposable. Capture hashes before verification to avoid blessing a concurrent edit.
        var learning: [String: String] = [:]
        for entry in entries where entry.kind == "f" {
            if baseline[entry.path] == nil || checksum || round == 0 {
                if let hash = try? Self.fingerprint(root: root, path: entry.path), baseline[entry.path] != hash {
                    learning[entry.path] = hash
                }
            }
        }
        if !learning.isEmpty {
            // Bootstrap checksums only files already present locally. Hashing every remote
            // asset first would delay other workspaces without protecting any local content.
            let verification = support.appendingPathComponent("verification/\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: verification, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: verification) }
            let list = verification.appendingPathComponent("paths")
            try Data((learning.keys.sorted().joined(separator: "\0") + "\0").utf8).write(to: list)
            let checked = try await compare(workspace, destination: root, checksum: true,
                fileList: list, localSource: localSource)
            let checkedByPath = Dictionary(checked.map { ($0.path, $0) }, uniquingKeysWith: { _, last in last })
            entries = entries.map { checkedByPath[$0.path] ?? $0 }
            let equal = Set(checked.filter(\.contentMatches).map(\.path))
            for (path, hash) in learning where equal.contains(path) {
                if try Self.fingerprint(root: root, path: path) == hash { baseline[path] = hash }
            }
        }

        var candidates: [String: String] = [:]
        var issues: [String] = []
        var missing: [String] = []
        for entry in entries where entry.changed && entry.kind != "d" {
            guard entry.kind == "f" else {
                issues.append("Symbolic link requires manual review: \(entry.path)")
                continue
            }
            do {
                let current = try Self.fingerprint(root: root, path: entry.path)
                if let current, baseline[entry.path] == current {
                    candidates[entry.path] = current
                } else if current == nil && baseline[entry.path] == nil {
                    candidates[entry.path] = ""
                } else if current == nil {
                    missing.append(entry.path)
                    issues.append("Missing locally; restore requires confirmation: \(entry.path)")
                } else {
                    issues.append("Local changes or unverified existing file preserved: \(entry.path)")
                }
            } catch {
                issues.append(error.localizedDescription)
            }
        }
        let remoteFiles = Set(entries.map(\.path))
        for path in Array(baseline.keys) where !remoteFiles.contains(path) {
            if try Self.fingerprint(root: root, path: path) != nil {
                issues.append("Removed remotely; local copy preserved: \(path)")
            } else {
                baseline.removeValue(forKey: path)
            }
        }
        try save(baseline, key: key)
        return AutomaticDownloadPlan(workspace: workspace, key: key, candidates: candidates, issues: issues.sorted(),
                                     missingLocally: missing.sorted())
    }

    func apply(_ plan: AutomaticDownloadPlan, localSource: URL? = nil,
               permitted: @Sendable () async -> Bool = { true }) async throws -> AutomaticDownloadOutcome {
        guard !plan.candidates.isEmpty else { return .init(issues: plan.issues) }
        let staged = try await stage(plan, localSource: localSource)
        defer { staged.discard() }
        return try await commit(staged, permitted: permitted)
    }

    // Network I/O writes only an isolated staging directory; it must not reserve
    // the manual sync/UI lock. The original plan is revalidated before commit.
    func stage(_ plan: AutomaticDownloadPlan, localSource: URL? = nil) async throws -> StagedAutomaticDownload {
        try Task.checkCancellation()
        let transaction = support.appendingPathComponent("staging/\(UUID().uuidString)", isDirectory: true)
        let stage = transaction.appendingPathComponent("files", isDirectory: true)
        try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: true)
        var ready = false
        defer { if !ready { try? FileManager.default.removeItem(at: transaction) } }
        let list = transaction.appendingPathComponent("paths")
        let paths = plan.candidates.keys.sorted()
        try Data((paths.joined(separator: "\0") + "\0").utf8).write(to: list)
        let verified = try await downloadVerified(plan.workspace, into: stage, list: list, localSource: localSource)
        ready = true
        return StagedAutomaticDownload(plan: plan, transaction: transaction, verifiedPaths: verified)
    }

    // The host owns the project lock, existing conflict baseline and transactional publication.
    func downloadVerified(_ workspace: Workspace, into stage: URL, list: URL, localSource: URL? = nil, confirmed: Bool = false) async throws -> Set<String> {
        var args = arguments(workspace, confirmed: confirmed)
        args += ["--from0", "--files-from=\(list.path)", "--", source(workspace, localSource), stage.path + "/"]
        let download = try await shell.run("/usr/bin/rsync", args, timeout: 1800)
        guard download.exitCode == 0 else { throw AutomaticDownloadError.command(download.combinedOutput) }
        try Task.checkCancellation()
        // A file being written remotely must settle before its staged copy can replace a local file.
        let verification = try await compare(workspace, destination: stage, checksum: true,
            fileList: list, localSource: localSource, confirmed: confirmed)
        let unstable = Set(verification.filter(\.changed).map(\.path))
        let verified = Set(verification.filter { $0.kind == "f" }.map(\.path))
        return verified.subtracting(unstable)
    }

    func commit(_ staged: StagedAutomaticDownload,
                permitted: @Sendable () async -> Bool = { true }) async throws -> AutomaticDownloadOutcome {
        let operation = try RsyncService.executionGate.begin()
        defer { RsyncService.executionGate.end(operation) }
        let plan = staged.plan
        var outcome = AutomaticDownloadOutcome(issues: plan.issues)
        var baseline = try load(plan.key)
        let root = URL(fileURLWithPath: expandedPath(plan.workspace.localPath)).standardizedFileURL
        let recovery = root.appendingPathComponent(".serversync-recovery/\(UUID().uuidString)", isDirectory: true)
        for path in plan.candidates.keys.sorted() {
            try Task.checkCancellation()
            guard await permitted() else { throw CancellationError() }
            guard staged.verifiedPaths.contains(path) else { continue }
            do {
                let expected = plan.candidates[path]!
                guard (try Self.fingerprint(root: root, path: path) ?? "") == expected else {
                    outcome.issues.append("Edited during download; local file preserved: \(path)")
                    continue
                }
                let hash = try Self.install(root: root, stage: staged.files, path: path, expected: expected, recovery: recovery)
                baseline[path] = hash
                outcome.downloaded.append(path)
            } catch {
                outcome.issues.append(error.localizedDescription)
            }
        }
        try save(baseline, key: plan.key)
        return outcome
    }

    private func compare(_ workspace: Workspace, destination: URL, checksum: Bool,
                         fileList: URL? = nil, localSource: URL?, confirmed: Bool = false) async throws -> [AutomaticDownloadEntry] {
        var args = arguments(workspace, confirmed: confirmed) + ["-n", "-ii", "--out-format=%i %n"]
        if checksum { args.append("--checksum") }
        if let fileList { args += ["--from0", "--files-from=\(fileList.path)"] }
        args += ["--", source(workspace, localSource), destination.path + "/"]
        let result = try await shell.run("/usr/bin/rsync", args, timeout: 120)
        guard result.exitCode == 0 else { throw AutomaticDownloadError.command(result.combinedOutput) }
        try Task.checkCancellation()
        return AutomaticDownloadEntry.parse(result.output)
    }

    private func arguments(_ workspace: Workspace, confirmed: Bool = false) -> [String] {
        var args = ["-rltz", "--8-bit-output", "--safe-links", "--timeout=30", "-e",
            rsyncSSHCommand() + " -o BatchMode=yes -o ConnectTimeout=8"]
        if confirmed { return args }
        for rule in workspace.excludeRules + Workspace.sensitivePatterns + Self.generatedNoiseRules + [".git", ".serversync-recovery", ".serversync-incoming-*"] {
            if !rule.isEmpty { args += ["--exclude", rule] }
        }
        return args
    }

    static let generatedNoiseRules = [".hvigor/", ".cxx/", ".venv-*/", "venv-*/",
        ".idea/workspace.xml", "~$*", "*.swp", "*.swo"]

    static func isGeneratedNoise(_ path: String) -> Bool {
        let components = path.split(separator: "/").map(String.init)
        for rule in generatedNoiseRules {
            if rule.hasSuffix("/") {
                let pattern = String(rule.dropLast())
                if components.dropLast().contains(where: { fnmatch(pattern, $0, 0) == 0 }) { return true }
            } else if rule.contains("/") {
                if path == rule || path.hasSuffix("/" + rule) { return true }
            } else if let name = components.last, fnmatch(rule, name, 0) == 0 {
                return true
            }
        }
        return false
    }

    private func source(_ workspace: Workspace, _ localSource: URL?) -> String {
        if let localSource { return localSource.path + "/" }
        let path = workspace.remotePath.hasSuffix("/") ? workspace.remotePath : workspace.remotePath + "/"
        return "\(workspace.sshHost):\(terminalShellQuote(path))"
    }

    private func load(_ key: String) throws -> [String: String] {
        if let cached = baselines[key] { return cached }
        let url = support.appendingPathComponent("baselines/\(key).json")
        guard FileManager.default.fileExists(atPath: url.path) else { return [:] }
        let decoded = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: url))
        baselines[key] = decoded
        return decoded
    }

    private func save(_ baseline: [String: String], key: String) throws {
        let directory = support.appendingPathComponent("baselines", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try JSONEncoder().encode(baseline).write(to: directory.appendingPathComponent(key + ".json"), options: .atomic)
        baselines[key] = baseline
    }

    static func requireDirectory(_ url: URL) throws {
        // Check every component, including the configured root, without traversing symlinks.
        var current = URL(fileURLWithPath: "/")
        for component in url.standardizedFileURL.pathComponents.dropFirst() {
            current.appendPathComponent(component)
            let attributes = try FileManager.default.attributesOfItem(atPath: current.path)
            guard attributes[.type] as? FileAttributeType == .typeDirectory else {
                throw AutomaticDownloadError.unsafePath(current.path)
            }
        }
    }

    static func fingerprint(root: URL, path: String) throws -> String? {
        guard SensitiveFileRules.isSafeRelativePath(path) else { throw AutomaticDownloadError.unsafePath(path) }
        try requireDirectory(root)
        let url = root.appendingPathComponent(path)
        var current = root
        for component in path.split(separator: "/").dropLast() {
            current.appendPathComponent(String(component))
            do {
                let attributes = try FileManager.default.attributesOfItem(atPath: current.path)
                guard attributes[.type] as? FileAttributeType == .typeDirectory else {
                    throw AutomaticDownloadError.unsafePath(current.path)
                }
            } catch CocoaError.fileReadNoSuchFile { return nil }
        }
        let descriptor = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else {
            if errno == ENOENT { return nil }
            throw AutomaticDownloadError.unsafePath(url.path)
        }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? handle.close() }
        var before = stat()
        guard fstat(descriptor, &before) == 0, before.st_mode & S_IFMT == S_IFREG else {
            throw AutomaticDownloadError.unsafePath(url.path)
        }
        var hash = SHA256()
        while let data = try handle.read(upToCount: 1_048_576), !data.isEmpty {
            try Task.checkCancellation()
            hash.update(data: data)
        }
        var after = stat()
        guard fstat(descriptor, &after) == 0, before.st_size == after.st_size,
              before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec,
              before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec,
              before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec,
              before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec else {
            throw AutomaticDownloadError.unsafePath(url.path)
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    static func install(root: URL, stage: URL, path: String, expected: String, recovery: URL) throws -> String {
        guard let hash = try fingerprint(root: stage, path: path) else {
            throw AutomaticDownloadError.unsafePath(path)
        }
        let target = root.appendingPathComponent(path)
        guard (try fingerprint(root: root, path: path) ?? "") == expected else {
            throw AutomaticDownloadError.command("Local edit preserved: \(path)")
        }
        try FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        try requireDirectory(target.deletingLastPathComponent())
        let incoming = target.deletingLastPathComponent().appendingPathComponent(".serversync-incoming-\(UUID().uuidString)")
        try FileManager.default.copyItem(at: stage.appendingPathComponent(path), to: incoming)
        var retainIncoming = false
        defer { if !retainIncoming { try? FileManager.default.removeItem(at: incoming) } }
        guard (try fingerprint(root: root, path: path) ?? "") == expected else {
            throw AutomaticDownloadError.command("Local edit preserved: \(path)")
        }
        if expected.isEmpty {
            // Exclusive rename refuses to replace a file created while staging.
            guard renamex_np(incoming.path, target.path, UInt32(RENAME_EXCL)) == 0 else {
                throw AutomaticDownloadError.command("Local destination changed; preserved: \(path)")
            }
        } else {
            let backup = recovery.appendingPathComponent(path)
            try FileManager.default.createDirectory(at: backup.deletingLastPathComponent(), withIntermediateDirectories: true)
            try requireDirectory(backup.deletingLastPathComponent())
            // Atomic swap retains the exact previous inode, including last-moment editor writes.
            guard renamex_np(incoming.path, target.path, UInt32(RENAME_SWAP)) == 0 else {
                throw AutomaticDownloadError.command("Could not safely replace: \(path)")
            }
            do {
                try FileManager.default.moveItem(at: incoming, to: backup)
            } catch {
                // Do not let deferred staging cleanup delete the only original copy.
                if renamex_np(incoming.path, target.path, UInt32(RENAME_SWAP)) != 0 {
                    retainIncoming = true
                    throw AutomaticDownloadError.command("Original file retained at \(incoming.path); review required.")
                }
                throw error
            }
        }
        return hash
    }
}
