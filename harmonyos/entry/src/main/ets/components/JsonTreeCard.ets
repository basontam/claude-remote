import { pasteboard } from '@kit.BasicServicesKit';
import { JsonNodeItem, MarkdownRun } from '../desktop/references';

@Component
export struct JsonTreeCard {
  @Prop language: string = 'json';
  @Prop summary: string = '';
  @Prop nodes: JsonNodeItem[] = [];
  @Prop runs: MarkdownRun[] = [];
  @Prop rawText: string = '';
  @Prop bodySize: number = 16;
  @Prop available: number = 0;
  @StorageProp('darkMode') darkMode: boolean = false;
  @State viewMode: string = 'source';
  @State collapsedIds: string[] = [];
  @State copied: boolean = false;

  private readonly tokens: Record<string, Resource> = {
    'comment': $r('app.color.syntax_comment'),
    'keyword': $r('app.color.syntax_keyword'),
    'string': $r('app.color.syntax_string'),
    'number': $r('app.color.syntax_number'),
    'type': $r('app.color.syntax_type'),
    'fn': $r('app.color.syntax_fn'),
    'key': $r('app.color.syntax_key')
  };

  aboutToAppear(): void {
    // 节点较多时默认折叠 2 层以下，确保折叠屏外屏和内屏首屏都清晰整洁
    if (this.nodes.length > 20) {
      const initial: string[] = [];
      for (let i = 0; i < this.nodes.length; i++) {
        const n = this.nodes[i];
        if (n.depth >= 2 && n.childCount > 0) {
          initial.push(n.id);
        }
      }
      this.collapsedIds = initial;
    }
  }

  private isNarrow(): boolean {
    return this.available > 0 && this.available < 390;
  }

  private indentStep(): number {
    return this.isNarrow() ? 10 : 14;
  }

  private maxBodyHeight(): number {
    if (this.bodySize <= 13) return 190;
    return this.available >= 520 ? 360 : 260;
  }

  private isCollapsed(id: string): boolean {
    return this.collapsedIds.includes(id);
  }

  private toggleNode(id: string): void {
    if (this.collapsedIds.includes(id)) {
      this.collapsedIds = this.collapsedIds.filter((item: string) => item !== id);
    } else {
      this.collapsedIds = this.collapsedIds.concat([id]);
    }
  }

  private visibleNodes(): JsonNodeItem[] {
    const collapsedSet = new Set<string>(this.collapsedIds);
    const parentById = new Map<string, string>();
    for (let i = 0; i < this.nodes.length; i++) {
      parentById.set(this.nodes[i].id, this.nodes[i].parentId);
    }
    const result: JsonNodeItem[] = [];
    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i];
      let hidden = false;
      let ancestor = node.parentId;
      while (ancestor) {
        if (collapsedSet.has(ancestor)) {
          hidden = true;
          break;
        }
        ancestor = parentById.get(ancestor) || '';
      }
      if (!hidden) result.push(node);
    }
    return result;
  }

  private valueColor(kind: string): ResourceColor {
    if (kind === 'string') return $r('app.color.syntax_string');
    if (kind === 'number') return $r('app.color.syntax_number');
    if (kind === 'boolean') return $r('app.color.syntax_keyword');
    if (kind === 'null') return $r('sys.color.font_tertiary');
    return $r('sys.color.font_secondary');
  }

  private async copyJson(): Promise<void> {
    try {
      await pasteboard.getSystemPasteboard().setData(
        pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, this.rawText || '')
      );
      this.copied = true;
      setTimeout(() => { this.copied = false; }, 1500);
    } catch { /* ignore */ }
  }

  build() {
    Column() {
      Row({ space: 6 }) {
        Text(this.language || 'json')
          .fontSize(Math.max(11, this.bodySize - 2))
          .fontWeight(FontWeight.Medium)
          .fontColor($r('sys.color.font_secondary'))
        if (this.summary && !this.isNarrow()) {
          Text(this.summary)
            .fontSize(10.5)
            .fontColor($r('sys.color.font_tertiary'))
            .padding({ left: 6, right: 6, top: 1.5, bottom: 1.5 })
            .borderRadius(999)
            .backgroundColor($r('sys.color.comp_background_primary'))
        }
        Blank()
        Row({ space: 2 }) {
          Button('源码', { type: ButtonType.Normal })
            .height(24)
            .padding({ left: 7, right: 7 })
            .borderRadius(5)
            .fontSize(11)
            .fontColor(this.viewMode === 'source' ? $r('app.color.conversation_link') : $r('sys.color.font_secondary'))
            .backgroundColor(this.viewMode === 'source' ? $r('sys.color.comp_background_primary') : Color.Transparent)
            .onClick(() => { this.viewMode = 'source'; })
          Button('树形', { type: ButtonType.Normal })
            .height(24)
            .padding({ left: 7, right: 7 })
            .borderRadius(5)
            .fontSize(11)
            .fontColor(this.viewMode === 'tree' ? $r('app.color.conversation_link') : $r('sys.color.font_secondary'))
            .backgroundColor(this.viewMode === 'tree' ? $r('sys.color.comp_background_primary') : Color.Transparent)
            .onClick(() => { this.viewMode = 'tree'; })
        }
        .padding(2)
        .borderRadius(7)
        .backgroundColor($r('sys.color.comp_background_secondary'))

        Button(this.copied ? '已复制' : '复制', { type: ButtonType.Normal })
          .height(this.bodySize <= 13 ? 28 : 32)
          .fontSize(Math.max(11, this.bodySize - 2.5))
          .padding({ left: 6, right: 6 })
          .fontColor($r('sys.color.font_secondary'))
          .backgroundColor(Color.Transparent)
          .onClick(() => { void this.copyJson(); })
      }
      .width('100%')
      .padding({ left: 10, right: 6, top: 4, bottom: 4 })
      .alignItems(VerticalAlign.Center)

      Divider().color($r('sys.color.comp_divider'))

      if (this.viewMode === 'tree') {
        Scroll() {
          Scroll() {
            Column({ space: 2 }) {
              ForEach(this.visibleNodes(), (node: JsonNodeItem) => {
                Row({ space: 4 }) {
                  if (node.childCount > 0) {
                    Text(this.isCollapsed(node.id) ? '▸' : '▾')
                      .width(12)
                      .fontSize(11.5)
                      .fontColor($r('sys.color.font_secondary'))
                  } else {
                    Blank().width(12)
                  }
                  Text() {
                    if (node.key) {
                      Span(node.key)
                        .fontColor($r('app.color.syntax_key'))
                        .fontWeight(FontWeight.Medium)
                      Span(': ')
                        .fontColor($r('sys.color.font_secondary'))
                    }
                    Span(node.valueText)
                      .fontColor(this.valueColor(node.valueKind))
                  }
                  .fontFamily('monospace')
                  .fontSize(Math.max(11.5, this.bodySize - 2))
                  .lineHeight(Math.round(Math.max(11.5, this.bodySize - 2) * 1.55))
                  .copyOption(CopyOptions.InApp)
                }
                .padding({ left: 8 + node.depth * this.indentStep(), right: 10, top: 2, bottom: 2 })
                .alignItems(VerticalAlign.Top)
                .onClick(() => {
                  if (node.childCount > 0) this.toggleNode(node.id);
                })
              }, (node: JsonNodeItem) => node.id + ':' + (this.isCollapsed(node.id) ? 'C' : 'O'))
            }
            .alignItems(HorizontalAlign.Start)
            .padding({ top: 6, bottom: 6 })
          }
          .scrollable(ScrollDirection.Horizontal)
          .scrollBar(BarState.Auto)
          .align(Alignment.Start)
          .width('100%')
        }
        .width('100%')
        .constraintSize({ maxHeight: this.maxBodyHeight() })
        .scrollBar(BarState.Auto)
        .backgroundColor($r('sys.color.comp_background_primary'))
      } else {
        Scroll() {
          Text() {
            ForEach(this.runs, (run: MarkdownRun) => {
              Span(run.text)
                .fontSize(Math.max(11.5, this.bodySize - 1.5))
                .fontColor(this.tokens[run.token || ''] || $r('sys.color.font_primary'))
                .fontStyle(run.token === 'comment' ? FontStyle.Italic : FontStyle.Normal)
            }, (_run: MarkdownRun, i: number) => String(i) + ':' + String(this.bodySize))
          }
          .fontFamily('monospace')
          .fontSize(Math.max(11.5, this.bodySize - 1.5))
          .lineHeight(Math.round(Math.max(11.5, this.bodySize - 1.5) * 1.58))
          .copyOption(CopyOptions.InApp)
        }
        .width('100%')
        .align(Alignment.Start)
        .scrollable(ScrollDirection.Horizontal)
        .padding({ left: 12, right: 12, top: this.bodySize <= 13 ? 8 : 10, bottom: this.bodySize <= 13 ? 8 : 10 })
      }
    }
    .width('100%')
    .border({ width: 1, radius: 10, color: $r('sys.color.comp_divider') })
    .clip(true)
    .backgroundColor($r('sys.color.comp_background_tertiary'))
  }
}
