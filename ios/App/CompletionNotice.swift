import SwiftUI
import UserNotifications

@MainActor final class CompletionInbox: ObservableObject {
    static let shared = CompletionInbox()
    @Published private(set) var counts = UserDefaults.standard.dictionary(forKey:"notice.unread") as? [String:Int] ?? [:]
    private(set) var visible: String?
    static func key(_ host: UUID, _ sid: String) -> String { host.uuidString + "." + sid.lowercased() }

    func viewing(_ key: String?) {
        visible = key
        guard let key, counts.removeValue(forKey:key) != nil else { return }
        persist()
        let center = UNUserNotificationCenter.current()
        center.removeDeliveredNotifications(withIdentifiers:[key])
        center.removePendingNotificationRequests(withIdentifiers:[key])
    }
    func received(_ key: String) {
        guard visible != key else { return }
        counts[key,default:0] += 1
        persist()
    }
    private func persist() {
        UserDefaults.standard.set(counts,forKey:"notice.unread")
        let total = min(999,counts.values.reduce(0,+))
        Task { try? await UNUserNotificationCenter.current().setBadgeCount(total) }
    }
}

final class CompletionNotice: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static let route = Notification.Name("ClaudeRemote.openCompletedSession")
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey:Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions { [.banner,.sound] }
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        guard let host = info["host"] as? String, UUID(uuidString:host) != nil, let data = info["row"] as? Data,
              let row = try? JSONDecoder().decode(SessionRow.self,from:data), UUID(uuidString:row.id) != nil else { return }
        await MainActor.run {
            UserDefaults.standard.set(data,forKey:"active."+host)
            UserDefaults.standard.set(host,forKey:"notification.host")
            NotificationCenter.default.post(name:Self.route,object:nil,userInfo:["host":host,"row":data])
        }
    }
    @MainActor static func publish(host: UUID, row: SessionRow, preview: String, summary: String) async {
        let center = UNUserNotificationCenter.current()
        let key = CompletionInbox.key(host,row.id)
        CompletionInbox.shared.received(key)
        do {
            let settings = await center.notificationSettings()
            if settings.authorizationStatus == .notDetermined {
                guard try await center.requestAuthorization(options:[.alert,.sound,.badge]) else { return }
            } else if settings.authorizationStatus == .denied { return }
            let content = UNMutableNotificationContent()
            content.title = row.title + " · 任务已完成"
            let excerpt = (try? Conversation.call("stripMarkdownPreview",[preview]).toString()) ?? String(preview.prefix(90))
            content.badge = NSNumber(value:min(999,CompletionInbox.shared.counts.values.reduce(0,+)))
            content.body = [excerpt,summary].filter { !$0.isEmpty }.joined(separator:"\n")
            content.sound = .default
            content.userInfo = ["host":host.uuidString,"row":try JSONEncoder().encode(row)]
            try await center.add(UNNotificationRequest(identifier:key,content:content,trigger:nil))
            AppLog.shared.write("INFO","Notify","已投递完成通知")
        } catch { AppLog.shared.write("WARN","Notify",error.localizedDescription) }
    }
}
