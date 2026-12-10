import { common, Want } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { util } from '@kit.ArkTS';
import { BusinessError, pasteboard } from '@kit.BasicServicesKit';
import { pushService } from '@kit.PushKit';
import { appLog } from './AppLog';

const PREF_NAME: string = 'claude_remote';
const KEY_DEVICE_ID: string = 'push_device_id';
const KEY_PUSH_TOKEN: string = 'push_token';

function maskPushToken(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  if (s.length <= 18) return s.slice(0, 6) + '…';
  return s.slice(0, 10) + '…' + s.slice(-6);
}

function readStringField(obj: Record<string, Object>, key: string): string {
  const val = obj[key];
  return typeof val === 'string' ? val.trim() : '';
}

function extractSidFromUnknown(raw: Object | undefined): string {
  if (!raw) return '';
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, Object>;
        return readStringField(parsed, 'openSid') || readStringField(parsed, 'sid');
      } catch {
        return '';
      }
    }
    return '';
  }
  if (typeof raw === 'object') {
    const rec = raw as Record<string, Object>;
    const direct = readStringField(rec, 'openSid') || readStringField(rec, 'sid');
    if (direct) return direct;
    return extractSidFromUnknown(rec['data']);
  }
  return '';
}

class HarmonyPushService {
  private store?: preferences.Preferences;
  private deviceId: string = '';
  private token: string = '';
  private lastErrorCode: number = 0;
  private lastErrorMsg: string = '';
  private tokenSeq: number = 0;
  private inflightSeq: number = 0;
  private inflight?: Promise<string>;

  init(ctx: common.Context): void {
    if (!this.store) {
      try {
        this.store = preferences.getPreferencesSync(ctx, { name: PREF_NAME });
      } catch (e) {
        appLog.warn('Push', 'Preferences init failed: ' + ((e as Error).message || String(e)));
      }
    }
    if (!this.deviceId && this.store) {
      let saved = '';
      try {
        saved = (this.store.getSync(KEY_DEVICE_ID, '') as string) || '';
      } catch { /* ignore */ }
      if (saved) {
        this.deviceId = saved;
      } else {
        this.deviceId = 'hm-' + util.generateRandomUUID();
        try {
          this.store.putSync(KEY_DEVICE_ID, this.deviceId);
          void this.store.flush();
        } catch { /* ignore */ }
      }
    }
    if (!this.token && this.store) {
      try {
        this.token = (this.store.getSync(KEY_PUSH_TOKEN, '') as string) || '';
      } catch { /* ignore */ }
    }
    this.publishStorage(this.token ? '已缓存' : '等待获取');
  }

  private publishStorage(status: string): void {
    AppStorage.setOrCreate('pushTokenStatus', status);
    AppStorage.setOrCreate('pushTokenPreview', maskPushToken(this.token));
    AppStorage.setOrCreate('pushTokenSeq', this.tokenSeq);
  }

  getDeviceId(): string {
    if (!this.deviceId) {
      this.deviceId = 'hm-' + util.generateRandomUUID();
    }
    return this.deviceId;
  }

  getToken(): string {
    return this.token;
  }

  getLastErrorCode(): number {
    return this.lastErrorCode;
  }

  async obtainToken(forceRefresh: boolean = false): Promise<string> {
    if (this.inflight && !forceRefresh) return this.inflight;
    this.inflightSeq += 1;
    const reqSeq = this.inflightSeq;
    const task = (async (): Promise<string> => {
      this.publishStorage('获取中…');
      try {
        const obtained = (await pushService.getToken()) || '';
        const clean = obtained.trim();
        if (!clean) {
          this.lastErrorCode = -1;
          this.lastErrorMsg = 'empty token';
          this.publishStorage('获取失败（空令牌）');
          appLog.warn('Push', 'getToken returned empty string');
          return '';
        }
        const changed = clean !== this.token;
        this.token = clean;
        this.lastErrorCode = 0;
        this.lastErrorMsg = '';
        if (this.store) {
          try {
            this.store.putSync(KEY_PUSH_TOKEN, clean);
            await this.store.flush();
          } catch { /* ignore */ }
        }
        if (changed || this.tokenSeq === 0) {
          this.tokenSeq += 1;
        }
        this.publishStorage('已就绪');
        appLog.info('Push', 'Push ID ready len=' + String(clean.length) + ' head=' + clean.slice(0, 8) + ' device=' + this.getDeviceId().slice(0, 12));
        return clean;
      } catch (e) {
        const err = e as BusinessError;
        this.lastErrorCode = typeof err.code === 'number' ? err.code : -1;
        this.lastErrorMsg = err.message || String(e);
        this.publishStorage('获取失败 (' + String(this.lastErrorCode) + ')');
        appLog.warn('Push', 'getToken failed code=' + String(this.lastErrorCode) + ' msg=' + this.lastErrorMsg);
        return this.token;
      } finally {
        if (this.inflightSeq === reqSeq) {
          this.inflight = undefined;
        }
      }
    })();
    this.inflight = task;
    return task;
  }

  async copyTokenToClipboard(): Promise<boolean> {
    const clean = this.token.trim();
    if (!clean) return false;
    try {
      await pasteboard.getSystemPasteboard().setData(
        pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, clean)
      );
      return true;
    } catch {
      return false;
    }
  }

  extractOpenSidFromWant(want?: Want): string {
    const params = want?.parameters as Record<string, Object> | undefined;
    if (!params) return '';
    const direct = readStringField(params, 'openSid') || readStringField(params, 'sid');
    if (direct) return direct;
    const keys: string[] = ['data', 'ohos.aafwk.param.pushData', 'pushData', 'extraData', 'params'];
    for (let i = 0; i < keys.length; i++) {
      const found = extractSidFromUnknown(params[keys[i]]);
      if (found) return found;
    }
    return '';
  }
}

export const harmonyPush = new HarmonyPushService();
