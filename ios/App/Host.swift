import Foundation
import Security

extension CRTransport {
    static func run(_ operation: String, arguments: [String]) throws -> String {
        // Use a Foundation-owned argument list. iOS 27 crashed enumerating
        // the lazily bridged Swift array on the first saved-host login.
        let values = NSMutableArray(capacity: arguments.count)
        for argument in arguments { values.add(argument as NSString) }
        return try perform(operation, arguments: values)
    }
}

struct RemoteError: LocalizedError {
    var errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

struct Host: Codable, Identifiable, Hashable {
    var id = UUID()
    var name = ""
    var address = ""
    var port = "22"
    var user = ""
    var pin = ""
    var title: String { name.isEmpty ? address : name }
    var endpoint: [String] { [address, port, user] }
    var valid: Bool {
        !address.isEmpty && !user.isEmpty && UInt16(port).map { $0 > 0 } == true &&
        ![address, user].contains { $0.contains(where: { $0.isWhitespace || $0.asciiValue == 0 }) }
    }
}

actor SSH {
    static let shared = SSH()
    func run(_ op: String, _ args: [String]) throws -> String {
        do {
            if op == "login" { try Task.checkCancellation() }
            let reply = try CRTransport.run(op, arguments: args)
            if ["login","attach","detach","authorize","generate","import","upload","download"].contains(op) { AppLog.shared.write("INFO","SSH",op+" 成功") }
            return reply
        } catch { AppLog.shared.write("ERROR","SSH",op+" 失败"); throw error }
    }

    func connectVerified(_ host: Host, owner: String) throws {
        try Task.checkCancellation()
        let key = try key()
        _ = try run("login",host.endpoint + [host.pin,key.path,key.secret,owner])
    }

    // Each Keychain item points to an encrypted OpenSSH key in Application Support.
    // Commit the pointer only after generation/import succeeds.
    struct Key: Codable {
        let file: String
        let secret: String
        let publicKey: String
        var path: String { URL.applicationSupportDirectory.appending(path: file).path }
    }
    private let query: [String:Any]
    private var cachedKey: Key?
    init(identityService: String = "ClaudeRemote.SSH") {
        query = [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:identityService,kSecAttrAccount as String:"identity"]
    }

    func key() throws -> Key {
        if let cachedKey { return cachedKey }
        var lookup = query
        lookup[kSecReturnData as String] = true
        lookup[kSecReturnAttributes as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary,&item)
        if status == errSecItemNotFound { return try makeKey() }
        guard status == errSecSuccess, let record = item as? [String:Any], let data = record[kSecValueData as String] as? Data else {
            throw RemoteError("请解锁设备后读取 SSH 密钥（\(status)）")
        }
        let key = try JSONDecoder().decode(Key.self,from:data)
        let attributes: [FileAttributeKey:Any]
        do { attributes = try FileManager.default.attributesOfItem(atPath:key.path) }
        catch let error as CocoaError where [.fileReadNoSuchFile,.fileNoSuchFile].contains(error.code) {
            // A Keychain record can survive uninstall while its encrypted file does not.
            return try makeKey()
        }
        if attributes[.protectionKey] as? FileProtectionType != .completeUntilFirstUserAuthentication {
            try FileManager.default.setAttributes([.protectionKey:FileProtectionType.completeUntilFirstUserAuthentication],ofItemAtPath:key.path)
        }
        if record[kSecAttrAccessible as String] as? String != kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String {
            let update = [kSecAttrAccessible as String:kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
            guard SecItemUpdate(query as CFDictionary,update as CFDictionary) == errSecSuccess else {
                throw RemoteError("请解锁设备后更新 SSH 密钥访问权限")
            }
        }
        cachedKey = key
        return key
    }

    func makeKey(pem: String? = nil, password: String = "", algorithm:String = "Ed25519") throws -> Key {
        let dir = URL.applicationSupportDirectory
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = UUID().uuidString
        let url = dir.appending(path: file)
        let secret = UUID().uuidString + UUID().uuidString
        let pub = try pem.map { try run("import", [url.path, secret, $0, password]) }
            ?? run("generate", [url.path, secret, algorithm])
        do {
            try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: url.path)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var protectedURL = url
            try protectedURL.setResourceValues(values)
            let key = Key(file: file, secret: secret, publicKey: pub)
            let attrs: [String: Any] = [kSecValueData as String: try JSONEncoder().encode(key),
                                        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
            var oldQuery = query
            oldQuery[kSecReturnData as String] = true
            var previous: CFTypeRef?
            SecItemCopyMatching(oldQuery as CFDictionary, &previous)
            var status = SecItemUpdate(query as CFDictionary, attrs as CFDictionary)
            if status == errSecItemNotFound {
                status = SecItemAdd(query.merging(attrs) { _, new in new } as CFDictionary, nil)
            }
            guard status == errSecSuccess else { throw RemoteError("钥匙串保存失败（\(status)）") }
            if let data = previous as? Data, let old = try? JSONDecoder().decode(Key.self, from: data) {
                try? FileManager.default.removeItem(atPath: old.path)
            }
            cachedKey = key
            return key
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw error
        }
    }
}
