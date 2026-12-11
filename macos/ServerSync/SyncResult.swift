import Foundation

enum SyncDirection: String, Codable, CaseIterable, Identifiable {
    case upload
    case download

    var id: String { rawValue }

    var title: String {
        switch self {
        case .upload:
            return "Upload"
        case .download:
            return "Download"
        }
    }
}

struct SyncResult: Identifiable, Equatable {
    var id = UUID()
    var direction: SyncDirection
    var workspaceName: String
    var localPath: String
    var remotePath: String
    var command: String
    var output: String
    var exitCode: Int32
    var addedCount: Int
    var changedCount: Int
    var deletedCount: Int
    var skippedCount: Int
    var sensitiveMatches: [String]
    var workspaceID: UUID? = nil
    var sshHost: String? = nil

    var isSuccess: Bool {
        exitCode == 0
    }

    var itemCount: Int { addedCount + changedCount + deletedCount }
    var warnings: [String] { SyncOutput.warnings(in: output) }
    var logStatus: String { isSuccess ? (warnings.isEmpty ? "OK" : "Warnings") : "Failed" }
}

enum SyncOutput {
    static func changeLines(in output: String) -> [String] {
        output.split(separator: "\n").map(String.init).filter { line in
            if line.hasPrefix("*deleting ") { return true }
            guard let separator = line.firstIndex(of: " ") else { return false }
            let prefix = Array(line[..<separator])
            return [9, 11].contains(prefix.count)
                && [">", "<", "c", "h", "."].contains(prefix[0])
                && ["f", "d", "L", "D", "S"].contains(prefix[1])
                && prefix.dropFirst(2).allSatisfy { ".+cstpoguaxn? ".contains($0) }
        }
    }

    static func counts(in output: String) -> (added: Int, changed: Int, deleted: Int) {
        var counts = (added: 0, changed: 0, deleted: 0)
        for line in changeLines(in: output) {
            if line.hasPrefix("*deleting ") { counts.deleted += 1 }
            else if line.prefix(11).contains("++++++") { counts.added += 1 }
            else { counts.changed += 1 }
        }
        return counts
    }

    static func warnings(in output: String) -> [String] {
        output.split(separator: "\n").map(String.init).filter { line in
            guard changeLines(in: line).isEmpty else { return false }
            return line.localizedCaseInsensitiveContains("warning:")
                || line.localizedCaseInsensitiveContains("cannot delete non-empty directory")
                || line.hasPrefix("file has vanished:")
        }
    }
}

enum SensitiveFileReview: Sendable {
    case pending
    case skip
    case allowOnce([String])

    var approvedPaths: [String] {
        if case .allowOnce(let paths) = self { return paths }
        return []
    }

    var rsyncArguments: [String] {
        if case .pending = self { return [] }
        let includes = approvedPaths.filter(SensitiveFileRules.isSafeRelativePath).flatMap {
            ["--include", "/" + SensitiveFileRules.escapedFilterPath($0)]
        }
        return includes + Workspace.sensitivePatterns.flatMap { ["--exclude", $0] }
    }
}

enum SensitiveFileRules {
    static func paths(in output: String) -> [String] {
        Array(Set(output.split(separator: "\n").compactMap { line -> String? in
            guard let path = path(from: String(line)) else { return nil }
            let name = (path as NSString).lastPathComponent
            return Workspace.sensitivePatterns.contains { pattern in
                let expression = NSRegularExpression.escapedPattern(for: pattern)
                    .replacingOccurrences(of: "\\*", with: ".*")
                return name.range(of: "^\(expression)$", options: .regularExpression) != nil
            } ? path : nil
        })).sorted()
    }

    static func path(from line: String) -> String? {
        let encoded: String
        if line.hasPrefix("*deleting ") {
            encoded = String(line.dropFirst(10).drop(while: { $0 == " " }))
        } else {
            guard let separator = line.firstIndex(of: " ") else { return nil }
            let prefix = Array(line[..<separator])
            guard [9, 11].contains(prefix.count),
                  [">", "<", "c", "h", "."].contains(prefix[0]),
                  ["f", "L"].contains(prefix[1]) else { return nil }
            let value = String(line[line.index(after: separator)...])
            encoded = prefix[1] == "L" ? value.components(separatedBy: " -> ").first ?? value : value
        }
        guard !encoded.hasSuffix("/") else { return nil }
        let path = decodedRsyncPath(encoded)
        return isSafeRelativePath(path) ? path : nil
    }

    static func isSafeRelativePath(_ path: String) -> Bool {
        !path.isEmpty && !path.hasPrefix("/") && !path.contains("\0") &&
        !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." })
    }

    static func escapedFilterPath(_ path: String) -> String {
        path.reduce(into: "") { result, character in
            if "\\*?[]".contains(character) { result.append("\\") }
            result.append(character)
        }
    }

    static func decodedRsyncPath(_ path: String) -> String {
        let bytes = Array(path.utf8)
        var decoded: [UInt8] = []
        var index = 0
        while index < bytes.count {
            if index + 4 < bytes.count, bytes[index] == 92, bytes[index + 1] == 35,
               bytes[(index + 2)...(index + 4)].allSatisfy({ (48...55).contains($0) }) {
                let value = Int(bytes[index + 2] - 48) * 64 + Int(bytes[index + 3] - 48) * 8 + Int(bytes[index + 4] - 48)
                if value <= 255 {
                    decoded.append(UInt8(value))
                    index += 5
                    continue
                }
            }
            decoded.append(bytes[index])
            index += 1
        }
        return String(decoding: decoded, as: UTF8.self)
    }
}

struct SyncProgress: Equatable {
    var direction: SyncDirection
    var workspaceName: String
    var currentFile: String
    var completedCount: Int
    var totalCount: Int
    var outputTail: String
    var isRunning: Bool
    var isSuccess: Bool?
    var warnings: [String] = []
    var transferDetail: String? = nil

    mutating func finish(with result: SyncResult) {
        // A dry-run is an estimate, never evidence that those items were transferred.
        completedCount = result.itemCount
        totalCount = result.isSuccess ? result.itemCount : max(totalCount, result.itemCount)
        outputTail = result.output
        warnings = result.warnings
        transferDetail = nil
        isRunning = false
        isSuccess = result.isSuccess
        currentFile = statusText
    }

    var fraction: Double {
        guard totalCount > 0 else {
            return isSuccess == true ? 1 : 0
        }
        return min(isRunning ? 0.99 : 1, max(0, Double(completedCount) / Double(totalCount)))
    }

    var percentText: String {
        "\(Int((fraction * 100).rounded()))%"
    }

    var reachedEndOfItems: Bool {
        totalCount > 0 && completedCount >= totalCount
    }

    var statusText: String {
        if isSuccess == true {
            return warnings.isEmpty ? "Completed" : "Completed with Warnings"
        }
        if isSuccess == false {
            return "Failed"
        }
        if isRunning {
            return "Syncing"
        }
        return "Ready"
    }
}

enum SyncPresentation {
    static func changeLines(_ output: String) -> [String] {
        SyncOutput.changeLines(in: output)
    }

    static func title(direction: SyncDirection, status: String) -> String {
        switch status {
        case "Completed": return "\(direction.title) Complete"
        case "Completed with Warnings": return "\(direction.title) Finished with Warnings"
        case "Failed": return "\(direction.title) Failed"
        case "Up to Date": return "Already Up to Date"
        default: return direction.title
        }
    }

    static func canExecute(result: SyncResult?, progress: SyncProgress?) -> Bool {
        guard progress == nil, let result, result.isSuccess else { return false }
        return result.itemCount > 0
    }

    static func failureSummary(_ output: String) -> String {
        let lines = output.split(separator: "\n").map(String.init)
        let error = lines.first { line in
            ["error", "failed", "denied", "timed out"].contains { line.localizedCaseInsensitiveContains($0) }
        } ?? lines.first ?? "The transfer could not be completed."
        return error.count > 220 ? String(error.prefix(217)) + "..." : error
    }
}

struct SyncProgressUpdate: Sendable {
    var currentFile: String
    var completedCount: Int
    var output: String
    var transferDetail: String? = nil
}

enum RsyncTransferProgress {
    static func detail(from line: String) -> String? {
        let fields = line.split(whereSeparator: { $0.isWhitespace })
        guard fields.count >= 4,
              UInt64(fields[0].replacingOccurrences(of: ",", with: "")) != nil,
              fields[1].hasSuffix("%"), let percent = Int(fields[1].dropLast()),
              (0...100).contains(percent), fields[2].hasSuffix("/s"),
              fields[3].contains(":") else { return nil }
        return "\(fields[0]) bytes · \(fields[1]) of current file · \(fields[2])"
    }
}

enum ConnectionHealth: String {
    case unknown
    case healthy
    case warning
    case unavailable

    var label: String {
        switch self {
        case .unknown:
            return "Not checked"
        case .healthy:
            return "Ready"
        case .warning:
            return "Needs attention"
        case .unavailable:
            return "Unavailable"
        }
    }

    var symbolName: String {
        switch self {
        case .unknown:
            return "circle"
        case .healthy:
            return "checkmark.circle.fill"
        case .warning:
            return "exclamationmark.circle.fill"
        case .unavailable:
            return "xmark.circle.fill"
        }
    }
}
