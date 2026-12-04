import { UIAbility } from '@kit.AbilityKit';
import { display, window } from '@kit.ArkUI';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';

export default class EntryAbility extends UIAbility {
  private mainWindow?: window.Window;
  private suspendDelayId: number = -1;
  private resumeSeq: number = 0;
  private foldListenerActive: boolean = false;

  private updateFoldStatus = (status?: display.FoldStatus): void => {
    try {
      const s = status !== undefined ? status : (display.isFoldable() ? display.getFoldStatus() : display.FoldStatus.FOLD_STATUS_UNKNOWN);
      AppStorage.setOrCreate('folded', s === display.FoldStatus.FOLD_STATUS_FOLDED);
    } catch {
      AppStorage.setOrCreate('folded', false);
    }
  };

  private cancelSuspendDelay(): void {
    const id = this.suspendDelayId;
    this.suspendDelayId = -1;
    if (id >= 0) {
      try { backgroundTaskManager.cancelSuspendDelay(id); } catch { /* Already expired or cancelled. */ }
    }
  }

  private updateInsets = (): void => {
    const main = this.mainWindow;
    if (!main) return;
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
    this.mainWindow = stage.getMainWindowSync();
    await this.mainWindow.setWindowLayoutFullScreen(true);
    await this.mainWindow.setWindowSystemBarProperties({ statusBarColor:'#00000000', navigationBarColor:'#00000000' });
    AppStorage.setOrCreate('appForeground', true);
    AppStorage.setOrCreate('appResumeSeq', 0);
    this.updateFoldStatus();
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
  }
  onForeground(): void {
    this.cancelSuspendDelay();
    this.updateFoldStatus();
    AppStorage.setOrCreate('appForeground', true);
    this.resumeSeq += 1;
    AppStorage.setOrCreate('appResumeSeq', this.resumeSeq);
  }
  onBackground(): void {
    AppStorage.setOrCreate('appForeground', false);
    this.cancelSuspendDelay();
    try {
      const info = backgroundTaskManager.requestSuspendDelay('Keep SSH connection alive', () => {
        this.cancelSuspendDelay();
      });
      this.suspendDelayId = info.requestId;
    } catch {
      // Best-effort transient background window; foreground resume transparently restores SSH if suspended.
    }
  }
  onWindowStageDestroy(): void {
    this.cancelSuspendDelay();
    if (this.foldListenerActive) {
      try { display.off('foldStatusChange', this.updateFoldStatus); } catch { /* ignore */ }
      this.foldListenerActive = false;
    }
    this.mainWindow?.off('avoidAreaChange', this.updateInsets);
    this.mainWindow?.off('windowSizeChange', this.updateInsets);
    this.mainWindow = undefined;
  }
}
