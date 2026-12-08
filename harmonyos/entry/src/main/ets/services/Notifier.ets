import { common, wantAgent } from '@kit.AbilityKit';
import { notificationManager } from '@kit.NotificationKit';
import { appLog } from './AppLog';

function hashNotificationId(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return 10000 + (Math.abs(h) % 800000);
}

function stripMarkdownPreview(raw: string): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[#>*\-\s]+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '任务已完成，点击查看完整结果';
  return cleaned.length > 90 ? cleaned.slice(0, 90) + '…' : cleaned;
}

class TaskNotifier {
  private requestedOnce: boolean = false;
  private slotReady: boolean = false;
  private unreadBySession: Map<string, number> = new Map<string, number>();
  private badgeVersion: number = 0;

  private publishBadgeStorage(): number {
    let total = 0;
    this.unreadBySession.forEach((count: number) => {
      if (count > 0) total += count;
    });
    this.badgeVersion += 1;
    AppStorage.setOrCreate('unreadBadgeTotal', total);
    AppStorage.setOrCreate('unreadBadgeVersion', this.badgeVersion);
    return total;
  }

  getTotalUnread(): number {
    let total = 0;
    this.unreadBySession.forEach((count: number) => {
      if (count > 0) total += count;
    });
    return total;
  }

  getSessionUnread(sid: string): number {
    if (!sid) return 0;
    return this.unreadBySession.get(sid) ?? 0;
  }

  async syncSystemBadge(count?: number): Promise<void> {
    const target = Math.max(0, Math.min(999, count !== undefined ? count : this.getTotalUnread()));
    try {
      await notificationManager.setBadgeNumber(target);
      appLog.info('Notify', 'Updated app badge=' + String(target));
    } catch (e) {
      appLog.warn('Notify', 'setBadgeNumber skipped: ' + ((e as Error).message || String(e)));
    }
  }

  incrementSessionUnread(sid: string, syncNow: boolean = true): number {
    const key = sid || 'default';
    const next = (this.unreadBySession.get(key) ?? 0) + 1;
    this.unreadBySession.set(key, next);
    const total = this.publishBadgeStorage();
    if (syncNow) {
      void this.syncSystemBadge(total);
    }
    return total;
  }

  async clearSessionUnread(sid: string): Promise<void> {
    if (!sid) return;
    const had = (this.unreadBySession.get(sid) ?? 0) > 0;
    if (had) {
      this.unreadBySession.delete(sid);
    }
    const total = this.publishBadgeStorage();
    if (had) {
      await this.syncSystemBadge(total);
      try {
        await notificationManager.cancel(hashNotificationId(sid));
      } catch { /* notification already dismissed */ }
    }
  }

  async clearAllUnread(): Promise<void> {
    this.unreadBySession.clear();
    this.publishBadgeStorage();
    await this.syncSystemBadge(0);
  }

  async ensurePermission(ctx: common.UIAbilityContext): Promise<boolean> {
    try {
      if (notificationManager.isNotificationEnabledSync()) {
        await this.ensureSlot();
        return true;
      }
      if (this.requestedOnce) return false;
      this.requestedOnce = true;
      await notificationManager.requestEnableNotification(ctx);
      const enabled = notificationManager.isNotificationEnabledSync();
      if (enabled) await this.ensureSlot();
      appLog.info('Notify', 'Permission enabled=' + String(enabled));
      return enabled;
    } catch (e) {
      appLog.warn('Notify', 'requestEnableNotification skipped: ' + ((e as Error).message || String(e)));
      return false;
    }
  }

  private async ensureSlot(): Promise<void> {
    if (this.slotReady) return;
    try {
      await notificationManager.addSlot(notificationManager.SlotType.SOCIAL_COMMUNICATION);
      this.slotReady = true;
    } catch {
      this.slotReady = true;
    }
  }

  async notifyTaskCompleted(
    ctx: common.UIAbilityContext,
    sid: string,
    sessionTitle: string,
    previewText: string,
    statsSummary: string,
    addBadge: boolean = true
  ): Promise<void> {
    const badgeTotal = addBadge ? this.incrementSessionUnread(sid, false) : this.getTotalUnread();
    try {
      if (!notificationManager.isNotificationEnabledSync()) {
        if (addBadge) {
          await this.syncSystemBadge(badgeTotal);
        }
        return;
      }
      await this.ensureSlot();
      const id = hashNotificationId(sid || 'default');
      let agent: Object | undefined = undefined;
      try {
        const info: wantAgent.WantAgentInfo = {
          wants: [{
            bundleName: ctx.abilityInfo.bundleName,
            abilityName: ctx.abilityInfo.name,
            parameters: { 'openSid': sid }
          }],
          actionType: wantAgent.OperationType.START_ABILITY,
          requestCode: id,
          actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
        };
        agent = await wantAgent.getWantAgent(info);
      } catch { /* fallback without wantAgent */ }

      const cleanTitle = (sessionTitle || 'Claude Remote').trim();
      const body = stripMarkdownPreview(previewText);
      const req: notificationManager.NotificationRequest = {
        id: id,
        notificationSlotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
        content: {
          notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
          normal: {
            title: cleanTitle + ' · 任务已完成',
            text: body,
            additionalText: statsSummary || 'Claude Remote'
          }
        },
        tapDismissed: true,
        deliveryTime: Date.now()
      };
      if (addBadge) {
        req.badgeNumber = 1;
      }
      if (agent) {
        req.wantAgent = agent;
      }
      await notificationManager.publish(req);
      if (addBadge) {
        await this.syncSystemBadge(badgeTotal);
      }
      appLog.info('Notify', 'Published completion sid=' + sid.slice(0, 8) + ' badge=' + String(badgeTotal) + ' title=' + cleanTitle.slice(0, 32));
    } catch (e) {
      if (addBadge) {
        await this.syncSystemBadge(badgeTotal);
      }
      appLog.warn('Notify', 'Publish failed: ' + ((e as Error).message || String(e)));
    }
  }
}

export const taskNotifier = new TaskNotifier();
