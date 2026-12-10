import { AbilityConstant, Configuration, ConfigurationConstant, EnvironmentCallback, UIAbility, Want } from '@kit.AbilityKit';
import { display, window } from '@kit.ArkUI';
import { appLog } from '../services/AppLog';
import { backgroundKeepAlive } from '../services/BackgroundKeepAlive';
import { liveViewActivity } from '../services/LiveViewActivity';
import { taskNotifier } from '../services/Notifier';
import { harmonyPush } from '../services/PushService';

export default class EntryAbility extends UIAbility {
  private mainWindow?: window.Window;
  private resumeSeq: number = 0;
  private foldListenerActive: boolean = false;
  private envCallbackId: number = -1;

  private syncColorMode(colorMode?: ConfigurationConstant.ColorMode): void {
    const mode = colorMode !== undefined ? colorMode : this.context.config.colorMode;
    AppStorage.setOrCreate('darkMode', mode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK);
  }

  private captureNotificationWant(want?: Want): void {
    const sid = harmonyPush.extractOpenSidFromWant(want);
    if (sid.length > 0) {
      AppStorage.setOrCreate('notifyOpenSid', sid);
      appLog.info('Ability', 'Open from notification/push sid=' + sid.slice(0, 8));
    }
  }

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.captureNotificationWant(want);
  }

  onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.captureNotificationWant(want);
  }

  private updateFoldStatus = (status?: display.FoldStatus): void => {
    try {
      const s = status !== undefined ? status : (display.isFoldable() ? display.getFoldStatus() : display.FoldStatus.FOLD_STATUS_UNKNOWN);
      const isFolded = s === display.FoldStatus.FOLD_STATUS_FOLDED;
      AppStorage.setOrCreate('folded', isFolded);
      appLog.info('Display', 'foldStatus=' + String(s) + ' folded=' + String(isFolded));
    } catch {
      AppStorage.setOrCreate('folded', false);
    }
  };

  private updateWindowMetrics = (): void => {
    const main = this.mainWindow;
    if (!main) return;
    try {
      const rect = main.getWindowProperties().windowRect;
      const ui = main.getUIContext();
      if (rect.width > 0 && rect.height > 0) {
        AppStorage.setOrCreate('winWidthVp', ui.px2vp(rect.width));
        AppStorage.setOrCreate('winHeightVp', ui.px2vp(rect.height));
      }
    } catch { /* ignore */ }
  };

  private updateInsets = (): void => {
    const main = this.mainWindow;
    if (!main) return;
    this.updateWindowMetrics();
    const bars = main.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
    const cut = main.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
    const nav = main.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
    const ui = main.getUIContext();
    AppStorage.setOrCreate('edgeTop', ui.px2vp(Math.max(bars.topRect.height,cut.topRect.height)));
    AppStorage.setOrCreate('edgeBottom', ui.px2vp(Math.max(bars.bottomRect.height,nav.bottomRect.height,cut.bottomRect.height)));
    AppStorage.setOrCreate('edgeLeft', ui.px2vp(Math.max(bars.leftRect.width,cut.leftRect.width,nav.leftRect.width)));
    AppStorage.setOrCreate('edgeRight', ui.px2vp(Math.max(bars.rightRect.width,cut.rightRect.width,nav.rightRect.width)));
  };

  async onWindowStageCreate(stage: window.WindowStage): Promise<void> {
    appLog.init(this.context);
    taskNotifier.init(this.context);
    harmonyPush.init(this.context);
    backgroundKeepAlive.init(this.context);
    liveViewActivity.init(this.context);
    appLog.info('Ability', 'onWindowStageCreate');
    this.mainWindow = stage.getMainWindowSync();
    await this.mainWindow.setWindowLayoutFullScreen(true);
    await this.mainWindow.setWindowSystemBarProperties({ statusBarColor:'#00000000', navigationBarColor:'#00000000' });
    AppStorage.setOrCreate('appForeground', true);
    AppStorage.setOrCreate('appResumeSeq', 0);
    AppStorage.setOrCreate('unreadBadgeTotal', taskNotifier.getTotalUnread());
    AppStorage.setOrCreate('unreadBadgeVersion', 0);
    this.syncColorMode();
    try {
      const envCb: EnvironmentCallback = {
        onConfigurationUpdated: (cfg: Configuration) => {
          this.syncColorMode(cfg.colorMode);
        },
        onMemoryLevel: () => {}
      };
      this.envCallbackId = this.context.getApplicationContext().on('environment', envCb);
    } catch { /* ignore */ }
    this.updateFoldStatus();
    try {
      const rect = this.mainWindow.getWindowProperties().windowRect;
      if (rect.width > 0 && rect.height > 0) {
        const d = display.getDefaultDisplaySync();
        const density = d.densityPixels > 0 ? d.densityPixels : 3;
        AppStorage.setOrCreate('winWidthVp', rect.width / density);
        AppStorage.setOrCreate('winHeightVp', rect.height / density);
      }
    } catch { /* fallback to onAreaChange */ }
    try {
      if (display.isFoldable()) {
        display.on('foldStatusChange', this.updateFoldStatus);
        this.foldListenerActive = true;
      }
    } catch { /* Non-foldable or display service unavailable. */ }
    await stage.loadContent('pages/Index');
    this.updateInsets();
    this.mainWindow.on('avoidAreaChange', this.updateInsets);
    this.mainWindow.on('windowSizeChange', this.updateInsets);
    setTimeout(() => {
      void taskNotifier.ensurePermission(this.context).then(() => {
        if (AppStorage.get<boolean>('appForeground') !== false) {
          void taskNotifier.clearAllUnread();
        } else {
          void taskNotifier.syncSystemBadge(taskNotifier.getTotalUnread());
        }
        void harmonyPush.obtainToken();
      });
    }, 900);
  }
  onForeground(): void {
    backgroundKeepAlive.onForeground();
    this.updateFoldStatus();
    this.updateWindowMetrics();
    AppStorage.setOrCreate('appForeground', true);
    void taskNotifier.clearAllUnread();
    this.resumeSeq += 1;
    AppStorage.setOrCreate('appResumeSeq', this.resumeSeq);
    appLog.info('Ability', 'onForeground seq=' + String(this.resumeSeq));
  }
  onBackground(): void {
    AppStorage.setOrCreate('appForeground', false);
    backgroundKeepAlive.onBackground();
  }
  onWindowStageDestroy(): void {
    backgroundKeepAlive.destroy();
    void liveViewActivity.stopAll();
    if (this.envCallbackId >= 0) {
      try { this.context.getApplicationContext().off('environment', this.envCallbackId); } catch { /* ignore */ }
      this.envCallbackId = -1;
    }
    if (this.foldListenerActive) {
      try { display.off('foldStatusChange', this.updateFoldStatus); } catch { /* ignore */ }
      this.foldListenerActive = false;
    }
    this.mainWindow?.off('avoidAreaChange', this.updateInsets);
    this.mainWindow?.off('windowSizeChange', this.updateInsets);
    this.mainWindow = undefined;
  }
}
