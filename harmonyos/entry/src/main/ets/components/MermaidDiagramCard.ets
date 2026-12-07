import { webview } from '@kit.ArkWeb';
import { pasteboard } from '@kit.BasicServicesKit';
import { MarkdownRun } from '../desktop/references';

interface MermaidStatePayload {
  ok?: boolean;
  height?: number;
  error?: string;
}

@Component
export struct MermaidDiagramCard {
  @Prop @Watch('onPropsChanged') code: string = '';
  @Prop runs: MarkdownRun[] = [];
  @Prop bodySize: number = 16;
  @Prop @Watch('onPropsChanged') available: number = 0;
  @StorageProp('darkMode') @Watch('onPropsChanged') darkMode: boolean = false;
  @State viewMode: string = 'diagram';
  @State webHeight: number = 180;
  @State renderError: string = '';
  @State pageReady: boolean = false;
  @State copied: boolean = false;
  @State showFullscreen: boolean = false;
  @State fsPageReady: boolean = false;
  private webCtrl: webview.WebviewController = new webview.WebviewController();
  private fsWebCtrl: webview.WebviewController = new webview.WebviewController();

  private readonly tokens: Record<string, Resource> = {
    'comment': $r('app.color.syntax_comment'),
    'keyword': $r('app.color.syntax_keyword'),
    'string': $r('app.color.syntax_string'),
    'number': $r('app.color.syntax_number'),
    'type': $r('app.color.syntax_type'),
    'fn': $r('app.color.syntax_fn'),
    'key': $r('app.color.syntax_key')
  };

  private isNarrow(): boolean {
    return this.available > 0 && this.available < 390;
  }

  private isWide(): boolean {
    return this.available >= 520;
  }

  private maxInlineHeight(): number {
    if (this.bodySize <= 13) return 210;
    return this.isWide() ? 420 : 290;
  }

  private onPropsChanged(): void {
    if (this.pageReady && this.viewMode === 'diagram') {
      this.triggerRender(this.webCtrl, false);
    }
    if (this.fsPageReady && this.showFullscreen) {
      this.triggerRender(this.fsWebCtrl, true);
    }
  }

  private triggerRender(ctrl: webview.WebviewController, fullscreen: boolean): void {
    const script = 'window.renderMermaidDiagram && window.renderMermaidDiagram(' +
      JSON.stringify(this.code || '') + ',' +
      (this.darkMode ? 'true' : 'false') + ',' +
      (fullscreen ? 'true' : 'false') + ');';
    try {
      void ctrl.runJavaScript(script).catch(() => {});
    } catch { /* web not attached yet */ }
  }

  private handleConsoleMessage(msg: string, isFullscreen: boolean): boolean {
    const prefix = '__MERMAID_STATE__:';
    if (!msg.startsWith(prefix)) return false;
    try {
      const parsed = JSON.parse(msg.slice(prefix.length)) as MermaidStatePayload;
      if (parsed.ok) {
        if (!isFullscreen) {
          this.renderError = '';
          const measured = Number(parsed.height || 180);
          this.webHeight = Math.max(110, Math.min(this.maxInlineHeight(), Math.round(measured)));
        }
      } else if (!isFullscreen) {
        this.renderError = parsed.error || 'Mermaid 语法解析失败';
      }
    } catch { /* ignore malformed message */ }
    return true;
  }

  private async copySource(): Promise<void> {
    try {
      await pasteboard.getSystemPasteboard().setData(
        pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, this.code || '')
      );
      this.copied = true;
      setTimeout(() => { this.copied = false; }, 1500);
    } catch { /* ignore */ }
  }

  @Builder
  fullscreenOverlay() {
    Column() {
      Row({ space: 8 }) {
        Button('关闭', { type: ButtonType.Normal })
          .height(34)
          .padding({ left: 12, right: 12 })
          .borderRadius(8)
          .fontSize(13)
          .fontColor($r('sys.color.font_primary'))
          .backgroundColor($r('sys.color.comp_background_tertiary'))
          .onClick(() => {
            this.showFullscreen = false;
            this.fsPageReady = false;
          })
        Text('Mermaid 图表（双指可缩放）')
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('sys.color.font_primary'))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
        Button(this.copied ? '已复制' : '复制源码', { type: ButtonType.Normal })
          .height(34)
          .padding({ left: 10, right: 10 })
          .borderRadius(8)
          .fontSize(12.5)
          .fontColor($r('sys.color.font_secondary'))
          .backgroundColor($r('sys.color.comp_background_tertiary'))
          .onClick(() => { void this.copySource(); })
      }
      .width('100%')
      .padding({ left: 14, right: 14, top: 42, bottom: 10 })
      .backgroundColor($r('app.color.conversation_surface'))

      Divider().color($r('sys.color.comp_divider'))

      Web({ src: $rawfile('mermaid_viewer.html'), controller: this.fsWebCtrl })
        .width('100%')
        .layoutWeight(1)
        .javaScriptAccess(true)
        .fileAccess(true)
        .zoomAccess(true)
        .backgroundColor(Color.Transparent)
        .onPageEnd(() => {
          this.fsPageReady = true;
          this.triggerRender(this.fsWebCtrl, true);
        })
        .onConsole((ev: OnConsoleEvent): boolean => {
          return this.handleConsoleMessage(ev.message.getMessage(), true);
        })
    }
    .width('100%')
    .height('100%')
    .backgroundColor($r('app.color.conversation_surface'))
  }

  build() {
    Column() {
      Row({ space: this.isNarrow() ? 4 : 6 }) {
        Text(this.isNarrow() ? 'Mermaid' : 'Mermaid 图表')
          .fontSize(Math.max(11, this.bodySize - 2))
          .fontWeight(FontWeight.Medium)
          .fontColor($r('sys.color.font_secondary'))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)

        Row({ space: 2 }) {
          Button('图表', { type: ButtonType.Normal })
            .height(24)
            .padding({ left: 7, right: 7 })
            .borderRadius(5)
            .fontSize(11)
            .fontColor(this.viewMode === 'diagram' ? $r('app.color.conversation_link') : $r('sys.color.font_secondary'))
            .backgroundColor(this.viewMode === 'diagram' ? $r('sys.color.comp_background_primary') : Color.Transparent)
            .onClick(() => {
              this.viewMode = 'diagram';
              if (this.pageReady) this.triggerRender(this.webCtrl, false);
            })
          Button('源码', { type: ButtonType.Normal })
            .height(24)
            .padding({ left: 7, right: 7 })
            .borderRadius(5)
            .fontSize(11)
            .fontColor(this.viewMode === 'source' ? $r('app.color.conversation_link') : $r('sys.color.font_secondary'))
            .backgroundColor(this.viewMode === 'source' ? $r('sys.color.comp_background_primary') : Color.Transparent)
            .onClick(() => { this.viewMode = 'source'; })
        }
        .padding(2)
        .borderRadius(7)
        .backgroundColor($r('sys.color.comp_background_secondary'))

        if (this.viewMode === 'diagram' && !this.renderError) {
          Button({ type: ButtonType.Normal }) {
            SymbolGlyph($r('sys.symbol.arrow_up_left_and_arrow_down_right'))
              .fontSize(13)
              .fontColor([$r('sys.color.font_secondary')])
          }
          .width(28)
          .height(28)
          .padding(0)
          .borderRadius(6)
          .backgroundColor(Color.Transparent)
          .accessibilityText('全屏查看图表')
          .onClick(() => {
            this.fsPageReady = false;
            this.showFullscreen = true;
          })
        }

        Button(this.copied ? '已复制' : '复制', { type: ButtonType.Normal })
          .height(this.bodySize <= 13 ? 28 : 32)
          .fontSize(Math.max(11, this.bodySize - 2.5))
          .padding({ left: 6, right: 6 })
          .fontColor($r('sys.color.font_secondary'))
          .backgroundColor(Color.Transparent)
          .onClick(() => { void this.copySource(); })
      }
      .width('100%')
      .padding({ left: 10, right: 6, top: 4, bottom: 4 })
      .alignItems(VerticalAlign.Center)

      Divider().color($r('sys.color.comp_divider'))

      if (this.viewMode === 'source' || this.renderError) {
        if (this.renderError) {
          Text('图表回退为源码：' + this.renderError)
            .fontSize(11)
            .fontColor('#B45309')
            .width('100%')
            .padding({ left: 10, right: 10, top: 5, bottom: 3 })
        }
        Scroll() {
          Text() {
            ForEach(this.runs, (run: MarkdownRun) => {
              Span(run.text)
                .fontSize(Math.max(11, this.bodySize - 2))
                .fontColor(this.tokens[run.token || ''] || $r('sys.color.font_primary'))
                .fontStyle(run.token === 'comment' ? FontStyle.Italic : FontStyle.Normal)
            }, (_run: MarkdownRun, i: number) => String(i))
          }
          .fontFamily('monospace')
          .fontSize(Math.max(11, this.bodySize - 2))
          .lineHeight(Math.round(Math.max(11, this.bodySize - 2) * 1.55))
          .copyOption(CopyOptions.InApp)
        }
        .width('100%')
        .align(Alignment.Start)
        .scrollable(ScrollDirection.Horizontal)
        .padding({ left: 10, right: 10, top: 8, bottom: 8 })
      } else {
        Web({ src: $rawfile('mermaid_viewer.html'), controller: this.webCtrl })
          .width('100%')
          .height(this.webHeight)
          .javaScriptAccess(true)
          .fileAccess(true)
          .zoomAccess(false)
          .backgroundColor(Color.Transparent)
          .onPageEnd(() => {
            this.pageReady = true;
            this.triggerRender(this.webCtrl, false);
          })
          .onConsole((ev: OnConsoleEvent): boolean => {
            return this.handleConsoleMessage(ev.message.getMessage(), false);
          })
      }
    }
    .width('100%')
    .border({ width: 1, radius: 10, color: $r('sys.color.comp_divider') })
    .clip(true)
    .backgroundColor($r('sys.color.comp_background_tertiary'))
    .bindContentCover($$this.showFullscreen, this.fullscreenOverlay(), {
      modalTransition: ModalTransition.DEFAULT
    })
  }
}
