import { pasteboard } from '@kit.BasicServicesKit';
import { DiffRow, InlineSegment } from '../desktop/references';

@Component
export struct DiffViewCard {
  @Prop rows: DiffRow[] = [];
  @Prop rawText: string = '';
  @Prop title: string = 'Diff';
  @Prop added: number = 0;
  @Prop removed: number = 0;
  @Prop bodySize: number = 16;
  @Prop available: number = 0;
  @Prop compact: boolean = false;
  @StorageProp('darkMode') darkMode: boolean = false;
  @State copied: boolean = false;

  // 折叠屏内屏（>= 480vp）显示旧/新双行号列，外屏窄屏显示紧凑单行号列以最大化代码可视区
  private showDualGutter(): boolean {
    return !this.compact && this.available >= 480;
  }

  private codeFontSize(): number {
    if (this.compact || this.bodySize <= 13) return 11;
    return this.available >= 520 ? 12.5 : 11.5;
  }

  private maxBodyHeight(): number {
    if (this.compact || this.bodySize <= 13) return 190;
    return this.available >= 520 ? 340 : 250;
  }

  private rowBg(kind: string): ResourceColor {
    if (kind === 'add') return this.darkMode ? '#2422C55E' : '#1A22C55E';
    if (kind === 'del') return this.darkMode ? '#24EF4444' : '#18EF4444';
    if (kind === 'hunk') return this.darkMode ? '#1F60A5FA' : '#142563EB';
    return Color.Transparent;
  }

  private inlineHlBg(kind: string): ResourceColor {
    if (kind === 'add') return this.darkMode ? '#5222C55E' : '#4022C55E';
    return this.darkMode ? '#52EF4444' : '#3CEF4444';
  }

  private signColor(kind: string): ResourceColor {
    if (kind === 'add') return $r('app.color.syntax_diff_add');
    if (kind === 'del') return $r('app.color.syntax_diff_del');
    return $r('sys.color.font_secondary');
  }

  private lineNumberText(row: DiffRow): string {
    if (row.kind === 'del') return row.oldLine !== undefined ? String(row.oldLine) : '';
    if (row.newLine !== undefined) return String(row.newLine);
    return row.oldLine !== undefined ? String(row.oldLine) : '';
  }

  private visibleRows(): DiffRow[] {
    return this.rows.length > 260 ? this.rows.slice(0, 260) : this.rows;
  }

  private async copyDiff(): Promise<void> {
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
        Text(this.title || 'Diff')
          .fontSize(Math.max(11, this.bodySize - 2.5))
          .fontWeight(FontWeight.Medium)
          .fontColor($r('sys.color.font_secondary'))
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .flexShrink(1)
        if (this.added > 0) {
          Text('+' + String(this.added))
            .fontSize(11)
            .fontFamily('monospace')
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.syntax_diff_add'))
        }
        if (this.removed > 0) {
          Text('-' + String(this.removed))
            .fontSize(11)
            .fontFamily('monospace')
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.syntax_diff_del'))
        }
        Blank()
        Button(this.copied ? '已复制' : '复制', { type: ButtonType.Normal })
          .height(this.compact ? 26 : 30)
          .fontSize(11.5)
          .padding({ left: 6, right: 6 })
          .fontColor($r('sys.color.font_secondary'))
          .backgroundColor(Color.Transparent)
          .onClick(() => { void this.copyDiff(); })
      }
      .width('100%')
      .padding({ left: 10, right: 6, top: 3, bottom: 3 })
      .alignItems(VerticalAlign.Center)

      Divider().color($r('sys.color.comp_divider'))

      Scroll() {
        Scroll() {
          Column({ space: 0 }) {
            ForEach(this.visibleRows(), (row: DiffRow, idx: number) => {
              if (row.kind === 'hunk' || row.kind === 'meta') {
                Text(row.text || ' ')
                  .fontSize(this.codeFontSize() - 0.5)
                  .lineHeight(Math.round(this.codeFontSize() * 1.55))
                  .fontFamily('monospace')
                  .fontColor(row.kind === 'hunk' ? $r('app.color.syntax_diff_meta') : $r('sys.color.font_secondary'))
                  .backgroundColor(this.rowBg(row.kind))
                  .padding({ left: 8, right: 8, top: 2, bottom: 2 })
                  .constraintSize({ minWidth: '100%' })
              } else {
                Row({ space: 0 }) {
                  if (this.showDualGutter()) {
                    Text(row.oldLine !== undefined ? String(row.oldLine) : '')
                      .width(30)
                      .fontSize(this.codeFontSize() - 1)
                      .fontFamily('monospace')
                      .textAlign(TextAlign.End)
                      .fontColor($r('sys.color.font_tertiary'))
                      .padding({ right: 5 })
                    Text(row.newLine !== undefined ? String(row.newLine) : '')
                      .width(30)
                      .fontSize(this.codeFontSize() - 1)
                      .fontFamily('monospace')
                      .textAlign(TextAlign.End)
                      .fontColor($r('sys.color.font_tertiary'))
                      .padding({ right: 6 })
                  } else {
                    Text(this.lineNumberText(row))
                      .width(26)
                      .fontSize(this.codeFontSize() - 1)
                      .fontFamily('monospace')
                      .textAlign(TextAlign.End)
                      .fontColor($r('sys.color.font_tertiary'))
                      .padding({ right: 5 })
                  }
                  Text(row.prefix || ' ')
                    .width(12)
                    .fontSize(this.codeFontSize())
                    .fontFamily('monospace')
                    .fontWeight(FontWeight.Bold)
                    .textAlign(TextAlign.Center)
                    .fontColor(this.signColor(row.kind))
                  Text() {
                    if (row.segments && row.segments.length > 0) {
                      ForEach(row.segments, (seg: InlineSegment) => {
                        Span(seg.text)
                          .fontSize(this.codeFontSize())
                          .fontFamily('monospace')
                          .fontColor(row.kind === 'add' ? $r('app.color.syntax_diff_add')
                            : row.kind === 'del' ? $r('app.color.syntax_diff_del') : $r('sys.color.font_primary'))
                          .textBackgroundStyle({
                            color: seg.changed ? this.inlineHlBg(row.kind) : Color.Transparent,
                            radius: 2
                          })
                      }, (_seg: InlineSegment, si: number) => String(si))
                    } else {
                      Span(row.text || ' ')
                        .fontSize(this.codeFontSize())
                        .fontFamily('monospace')
                        .fontColor(row.kind === 'add' ? $r('app.color.syntax_diff_add')
                          : row.kind === 'del' ? $r('app.color.syntax_diff_del') : $r('sys.color.font_primary'))
                    }
                  }
                  .lineHeight(Math.round(this.codeFontSize() * 1.52))
                  .copyOption(CopyOptions.InApp)
                  .padding({ left: 3, right: 10 })
                }
                .constraintSize({ minWidth: '100%' })
                .alignItems(VerticalAlign.Top)
                .backgroundColor(this.rowBg(row.kind))
                .padding({ top: 1, bottom: 1 })
              }
            }, (_row: DiffRow, idx: number) => String(idx) + ':' + (this.showDualGutter() ? 'D' : 'S') + ':' + (this.darkMode ? '1' : '0'))
            if (this.rows.length > 260) {
              Text('已展示前 260 行变更（共 ' + String(this.rows.length) + ' 行），可点击复制查看完整 Diff')
                .fontSize(11)
                .fontColor($r('sys.color.font_secondary'))
                .padding({ left: 8, right: 8, top: 6, bottom: 4 })
            }
          }
          .alignItems(HorizontalAlign.Start)
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Auto)
        .align(Alignment.Start)
        .width('100%')
      }
      .width('100%')
      .constraintSize({ maxHeight: this.maxBodyHeight() })
      .scrollBar(BarState.Auto)
      .padding({ top: 4, bottom: 4 })
      .backgroundColor($r('sys.color.comp_background_primary'))
    }
    .width('100%')
    .border({ width: 1, radius: this.compact ? 8 : 10, color: $r('sys.color.comp_divider') })
    .clip(true)
    .backgroundColor($r('sys.color.comp_background_tertiary'))
  }
}
