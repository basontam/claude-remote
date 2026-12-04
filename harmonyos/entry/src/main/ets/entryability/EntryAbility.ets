import { UIAbility } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';

export default class EntryAbility extends UIAbility {
  private mainWindow?: window.Window;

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
    await stage.loadContent('pages/Index');
    this.updateInsets();
    this.mainWindow.on('avoidAreaChange', this.updateInsets);
    this.mainWindow.on('windowSizeChange', this.updateInsets);
  }
  onWindowStageDestroy(): void {
    this.mainWindow?.off('avoidAreaChange', this.updateInsets);
    this.mainWindow?.off('windowSizeChange', this.updateInsets);
    this.mainWindow = undefined;
  }
}
