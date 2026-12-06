import { common } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { connection } from '@kit.NetworkKit';
import { appLog } from './AppLog';

class BackgroundKeepAliveService {
  private desired: boolean = false;
  private suspendDelayId: number = -1;
  private netCon?: connection.NetConnection;
  private netRegistered: boolean = false;
  private netOnline: boolean = true;
  private lastNetId: number = -1;
  private lastSignature: string = '';
  private changeSeq: number = 0;
  private lostSeq: number = 0;

  init(_ctx: common.UIAbilityContext): void {
    AppStorage.setOrCreate('networkOnline', this.netOnline);
    AppStorage.setOrCreate('networkChangeSeq', this.changeSeq);
    AppStorage.setOrCreate('networkLostSeq', this.lostSeq);
    this.startNetworkMonitor();
  }

  private startNetworkMonitor(): void {
    if (this.netRegistered) return;
    try {
      try {
        const def = connection.getDefaultNetSync();
        if (def && def.netId > 0) {
          this.lastNetId = def.netId;
          this.netOnline = true;
          AppStorage.setOrCreate('networkOnline', true);
        }
      } catch { /* ignore initial query failure */ }

      const netCon = connection.createNetConnection();
      this.netCon = netCon;
      netCon.on('netAvailable', (handle: connection.NetHandle) => {
        const prevOnline = this.netOnline;
        const prevNetId = this.lastNetId;
        this.netOnline = true;
        this.lastNetId = handle.netId;
        AppStorage.setOrCreate('networkOnline', true);
        if (!prevOnline || (prevNetId >= 0 && prevNetId !== handle.netId)) {
          this.changeSeq += 1;
          AppStorage.setOrCreate('networkChangeSeq', this.changeSeq);
          appLog.info('Net', 'netAvailable id=' + String(handle.netId) + ' prev=' + String(prevNetId) +
            ' wasOnline=' + String(prevOnline) + ' seq=' + String(this.changeSeq));
        } else {
          appLog.info('Net', 'netAvailable initial id=' + String(handle.netId));
        }
      });

      netCon.on('netConnectionPropertiesChange', (info: connection.NetConnectionPropertyInfo) => {
        const iface = info.connectionProperties?.interfaceName || '';
        const addrs = (info.connectionProperties?.linkAddresses || [])
          .map((la: connection.LinkAddress) => la.address?.address || '')
          .filter((a: string) => a.length > 0)
          .sort()
          .join(',');
        const sig = String(info.netHandle.netId) + '|' + iface + '|' + addrs;
        const prevSig = this.lastSignature;
        this.lastSignature = sig;
        this.netOnline = true;
        this.lastNetId = info.netHandle.netId;
        AppStorage.setOrCreate('networkOnline', true);
        if (prevSig && prevSig !== sig) {
          this.changeSeq += 1;
          AppStorage.setOrCreate('networkChangeSeq', this.changeSeq);
          appLog.info('Net', 'netPropsChanged ' + iface + ' id=' + String(info.netHandle.netId) + ' seq=' + String(this.changeSeq));
        }
      });

      netCon.on('netLost', (handle: connection.NetHandle) => {
        appLog.warn('Net', 'netLost id=' + String(handle.netId) + ' active=' + String(this.lastNetId));
        if (this.lastNetId < 0 || handle.netId === this.lastNetId) {
          let stillHasDefault = false;
          try {
            const def = connection.getDefaultNetSync();
            if (def && def.netId > 0 && def.netId !== handle.netId) {
              stillHasDefault = true;
              this.lastNetId = def.netId;
            }
          } catch { /* no default net */ }
          if (stillHasDefault) {
            this.changeSeq += 1;
            AppStorage.setOrCreate('networkChangeSeq', this.changeSeq);
            appLog.info('Net', 'Switched to fallback net id=' + String(this.lastNetId) + ' seq=' + String(this.changeSeq));
          } else {
            this.netOnline = false;
            this.lastSignature = '';
            AppStorage.setOrCreate('networkOnline', false);
            this.lostSeq += 1;
            AppStorage.setOrCreate('networkLostSeq', this.lostSeq);
          }
        }
      });

      netCon.on('netUnavailable', () => {
        appLog.warn('Net', 'netUnavailable');
        this.netOnline = false;
        this.lastSignature = '';
        AppStorage.setOrCreate('networkOnline', false);
        this.lostSeq += 1;
        AppStorage.setOrCreate('networkLostSeq', this.lostSeq);
      });

      netCon.register((err: BusinessError) => {
        if (err) {
          appLog.warn('Net', 'NetConnection register failed: code=' + String(err.code || '') + ' ' + (err.message || ''));
          this.netRegistered = false;
        } else {
          this.netRegistered = true;
          appLog.info('Net', 'NetConnection monitor active');
        }
      });
    } catch (e) {
      const err = e as BusinessError;
      appLog.warn('Net', 'NetConnection init failed: code=' + String(err.code || '') + ' ' + (err.message || String(e)));
    }
  }

  private stopNetworkMonitor(): void {
    const netCon = this.netCon;
    this.netCon = undefined;
    if (netCon && this.netRegistered) {
      this.netRegistered = false;
      try {
        netCon.unregister(() => { /* ignore */ });
      } catch { /* ignore */ }
    }
  }

  setDesired(active: boolean): void {
    this.desired = active;
    if (!active) {
      this.cancelSuspendDelay();
    }
  }

  cancelSuspendDelay(): void {
    const id = this.suspendDelayId;
    this.suspendDelayId = -1;
    if (id >= 0) {
      try { backgroundTaskManager.cancelSuspendDelay(id); } catch { /* already expired */ }
    }
  }

  onForeground(): void {
    this.cancelSuspendDelay();
  }

  onBackground(): void {
    if (!this.desired) return;
    this.cancelSuspendDelay();
    try {
      const info = backgroundTaskManager.requestSuspendDelay('Keep SSH connection alive briefly', () => {
        this.cancelSuspendDelay();
      });
      this.suspendDelayId = info.requestId;
    } catch {
      // Transient task is best-effort and never shows a lock-screen banner.
    }
  }

  destroy(): void {
    this.desired = false;
    this.cancelSuspendDelay();
    this.stopNetworkMonitor();
  }
}

export const backgroundKeepAlive = new BackgroundKeepAliveService();
