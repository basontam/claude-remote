import { fileIcon } from '../services/FileType';
import { pasteboard } from '@kit.BasicServicesKit';
import { common } from '@kit.AbilityKit';
import { chatMarkdown, MarkdownBlock, MarkdownRun } from '../desktop/references';
import { renderMathForArkUI, RenderedMath } from '../services/MathCache';
import { MermaidDiagramCard } from './MermaidDiagramCard';
import { DiffViewCard } from './DiffViewCard';
import { JsonTreeCard } from './JsonTreeCard';

export const CHAT_BODY_SIZE: number = 16;

interface TableLayout {
  scrollable: boolean;
  widths: number[];
  totalWidth: number;
  cellSize: number;
  padH: number;
  padV: number;
}

interface CalloutStyle {
  accent: string;
  bg: string;
  border: string;
  symbol: Resource;
}

function visualUnits(runs: MarkdownRun[]): number {
  let units = 0;
  for (let i = 0; i < runs.length; i++) {
    const s = runs[i].text || '';
    for (let j = 0; j < s.length; j++) {
      const code = s.charCodeAt(j);
      units += code > 0x7f ? 2 : 1;
    }
  }
  return Math.max(2, units);
}

function computeTableLayout(cells: MarkdownRun[][][], available: number, bodySize: number): TableLayout {
  const cols = cells.length > 0 ? Math.max(1, cells[0].length) : 1;
  const compact = bodySize <= 13;
  const cellSize = compact ? Math.max(12, bodySize) : Math.max(13, bodySize - 1);
  const padH = compact ? 7 : 9;
  const padV = compact ? 5 : 7;
  const charW = cellSize * 0.56;
  const avail = available > 80 ? available : 320;

  const weights: number[] = [];
  const minWidths: number[] = [];
  for (let c = 0; c < cols; c++) {
    let maxU = 4;
    let headerU = 4;
    for (let r = 0; r < cells.length; r++) {
      const row = cells[r];
      if (c < row.length) {
        const u = visualUnits(row[c]);
        if (r === 0) headerU = u;
        if (u > maxU) maxU = u;
      }
    }
    // Cap weight so a single verbose column does not starve short columns.
    const capped = Math.min(28, Math.max(4, maxU));
    weights.push(capped);
    const minNeed = Math.max(compact ? 42 : 48, Math.min(compact ? 96 : 112, Math.round(Math.min(headerU + 2, capped) * charW + padH * 2 + 2)));
    minWidths.push(minNeed);
  }

  let totalMin = 0;
  let totalWeight = 0;
  for (let c = 0; c < cols; c++) {
    totalMin += minWidths[c];
    totalWeight += weights[c];
  }

  if (totalMin <= avail) {
    // Fit 100% of container width cleanly without horizontal scrollbar.
    const extra = avail - totalMin;
    const widths: number[] = [];
    let used = 0;
    for (let c = 0; c < cols; c++) {
      if (c === cols - 1) {
        widths.push(Math.max(minWidths[c], avail - used));
      } else {
        const w = Math.round(minWidths[c] + (extra * weights[c]) / Math.max(1, totalWeight));
        widths.push(w);
        used += w;
      }
    }
    return { scrollable: false, widths: widths, totalWidth: avail, cellSize: cellSize, padH: padH, padV: padV };
  }

  // Only scroll horizontally when columns genuinely exceed screen width.
  const scrollWidths: number[] = [];
  let sumW = 0;
  for (let c = 0; c < cols; c++) {
    const w = Math.max(minWidths[c], Math.min(compact ? 168 : 200, Math.round(weights[c] * charW + padH * 2 + 4)));
    scrollWidths.push(w);
    sumW += w;
  }
  return { scrollable: true, widths: scrollWidths, totalWidth: sumW, cellSize: cellSize, padH: padH, padV: padV };
}

function getCalloutStyle(kind: string, darkMode: boolean): CalloutStyle {
  if (kind === 'tip') {
    return {
      accent: darkMode ? '#4ADE80' : '#16A34A',
      bg: darkMode ? '#1F16A34A' : '#1216A34A',
      border: darkMode ? '#4D4ADE80' : '#3316A34A',
      symbol: $r('sys.symbol.lightbulb')
    };
  }
  if (kind === 'important') {
    return {
      accent: darkMode ? '#C084FC' : '#7C3AED',
      bg: darkMode ? '#1F7C3AED' : '#127C3AED',
      border: darkMode ? '#4DC084FC' : '#337C3AED',
      symbol: $r('sys.symbol.exclamationmark_circle')
    };
  }
  if (kind === 'warning') {
    return {
      accent: darkMode ? '#FBBF24' : '#D97706',
      bg: darkMode ? '#22D97706' : '#14D97706',
      border: darkMode ? '#4DFBBF24' : '#38D97706',
      symbol: $r('sys.symbol.exclamationmark_triangle')
    };
  }
  if (kind === 'caution') {
    return {
      accent: darkMode ? '#F87171' : '#DC2626',
      bg: darkMode ? '#22DC2626' : '#14DC2626',
      border: darkMode ? '#4DF87171' : '#38DC2626',
      symbol: $r('sys.symbol.exclamationmark_shield_fill')
    };
  }
  return {
    accent: darkMode ? '#60A5FA' : '#2563EB',
    bg: darkMode ? '#1F2563EB' : '#122563EB',
    border: darkMode ? '#4D60A5FA' : '#332563EB',
    symbol: $r('sys.symbol.info_circle')
  };
}

@Component
export struct ChatMarkdown {
  @Prop @Watch('parse') source: string = '';
  @Prop cwd: string = '';
  @Prop root: string = '';
  @Prop bodySize: number = CHAT_BODY_SIZE;
  @Prop linkVersion: number = 0;
  @Prop imageVersion: number = 0;
  @StorageProp('darkMode') darkMode: boolean = false;
  @StorageProp('mathRasterVersion') mathRasterVersion: number = 0;
  @State available: number = 0;
  @State copyIndex: number = -1;
  @State copyStatus: string = '';
  @State csvSourceIndices: number[] = [];
  @State openDetailIndices: number[] = [];
  openLink: (href: string) => void = () => {};
  canLink: (href: string) => boolean = () => true;
  resolveImage: (href: string) => string = () => '';
  @State blocks: MarkdownBlock[] = [];

  private hostContext(): common.Context | undefined {
    try { return this.getUIContext().getHostContext(); } catch { return undefined; }
  }
  private renderMath(tex: string, display: boolean, size: number): RenderedMath {
    return renderMathForArkUI(this.hostContext(), tex, display, size, this.darkMode);
  }
  private async copyMathSource(tex: string, index: number): Promise<void> {
    this.copyIndex = index;
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, tex));
      this.copyStatus = '已复制公式';
      this.getUIContext().getPromptAction().showToast({ message: '已复制 LaTeX 公式' });
    } catch { this.copyStatus = '复制失败'; }
  }
  aboutToAppear(): void { this.parse(); }
  private parse(): void {
    const parsed = chatMarkdown(this.source, this.cwd, this.root);
    this.blocks = parsed;
    this.copyIndex = -1;
    this.csvSourceIndices = [];
    const defaults: number[] = [];
    for (let i = 0; i < parsed.length; i++) {
      if (parsed[i].kind === 'details' && parsed[i].defaultOpen) {
        defaults.push(i);
      }
    }
    this.openDetailIndices = defaults;
  }

  private readonly tokens: Record<string, Resource> = {
    'comment': $r('app.color.syntax_comment'),
    'keyword': $r('app.color.syntax_keyword'),
    'string': $r('app.color.syntax_string'),
    'number': $r('app.color.syntax_number'),
    'type': $r('app.color.syntax_type'),
    'fn': $r('app.color.syntax_fn'),
    'key': $r('app.color.syntax_key'),
    'diff-add': $r('app.color.syntax_diff_add'),
    'diff-del': $r('app.color.syntax_diff_del'),
    'diff-meta': $r('app.color.syntax_diff_meta')
  };

  private isWide(): boolean {
    return this.available >= 520;
  }

  private isNarrow(): boolean {
    return this.available > 0 && this.available < 390;
  }

  private isCsvShowingSource(index: number): boolean {
    return this.csvSourceIndices.includes(index);
  }

  private setCsvMode(index: number, sourceMode: boolean): void {
    if (sourceMode) {
      if (!this.csvSourceIndices.includes(index)) {
        this.csvSourceIndices = this.csvSourceIndices.concat([index]);
      }
    } else {
      this.csvSourceIndices = this.csvSourceIndices.filter((i: number) => i !== index);
    }
  }

  private isDetailOpen(index: number): boolean {
    return this.openDetailIndices.includes(index);
  }

  private toggleDetail(index: number): void {
    if (this.openDetailIndices.includes(index)) {
      this.openDetailIndices = this.openDetailIndices.filter((i: number) => i !== index);
    } else {
      this.openDetailIndices = this.openDetailIndices.concat([index]);
    }
  }

  private async copyBlock(b: MarkdownBlock, index: number): Promise<void> {
    this.copyIndex = index;
    const content = b.rawText !== undefined ? b.rawText : b.runs.map((r: MarkdownRun) => r.text).join('');
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, content));
      this.copyStatus = '已复制';
    } catch { this.copyStatus = '复制失败'; }
  }

  private headingSize(depth: number): number {
    if (this.bodySize <= 13) {
      return depth === 1 ? this.bodySize + 3 : depth === 2 ? this.bodySize + 1 : this.bodySize;
    }
    return depth === 1 ? this.bodySize + 4 : depth === 2 ? this.bodySize + 2 : this.bodySize;
  }

  @Builder
  richText(runs: MarkdownRun[], size: number, strong: boolean, muted: boolean, alignment: TextAlign = TextAlign.Start) {
    Text() {
      ForEach(runs, (run: MarkdownRun) => {
        if (run.math) {
          if (this.renderMath(run.text, false, size).uri) {
            ImageSpan(this.renderMath(run.text, false, size).uri)
              .width(this.renderMath(run.text, false, size).widthVp)
              .height(this.renderMath(run.text, false, size).heightVp)
              .objectFit(ImageFit.Contain)
              .verticalAlign(ImageSpanAlignment.CENTER)
              .margin({ left: 1.5, right: 1.5 })
          } else {
            Span(this.renderMath(run.text, false, size).fallback || run.text)
              .fontSize(size)
              .fontStyle(FontStyle.Italic)
              .fontFamily('serif')
          }
        } else if (run.footnote) {
          Span(run.text)
            .fontSize(Math.max(10.5, size - 3))
            .fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.conversation_link'))
        } else if (run.href && (/^https?:\/\/\S+$/i.test(run.href) || this.canLink(run.href))) {
          if (!/^https?:\/\/\S+$/i.test(run.href)) {
            ImageSpan(fileIcon(run.href.split(/[?#]/)[0].replace(/:\d+(?::\d+)?$/, ''))).width(size).height(size)
              .verticalAlign(ImageSpanAlignment.CENTER).margin({ right: 3 }).onClick(() => this.openLink(run.href!))
          }
          Span(run.text).fontSize(size).fontColor($r('app.color.conversation_link')).decoration({ type: TextDecorationType.Underline, color: $r('app.color.conversation_link') })
            .fontWeight(strong || run.bold ? FontWeight.Bold : FontWeight.Normal)
            .fontFamily(run.code ? 'monospace' : 'sans-serif').fontStyle(run.italic ? FontStyle.Italic : FontStyle.Normal)
            .onClick(() => this.openLink(run.href!))
        } else {
          Span(run.text).fontSize(size).fontWeight(strong || run.bold ? FontWeight.Bold : FontWeight.Normal)
            .fontStyle(run.italic ? FontStyle.Italic : FontStyle.Normal)
            .fontFamily(run.code ? 'monospace' : 'sans-serif')
            .decoration({ type: run.strike ? TextDecorationType.LineThrough : TextDecorationType.None })
            .textBackgroundStyle({ color: run.code ? $r('sys.color.comp_background_tertiary') : Color.Transparent, radius: 3 })
        }
      }, (_run: MarkdownRun, i: number) => String(i) + ':' + String(size) + ':' + (_run.math ? ('M' + (this.darkMode ? '1' : '0') + 'R' + String(this.mathRasterVersion)) : '') + ':' + (_run.href ? ((/^https?:\/\/\S+$/i.test(_run.href) || this.canLink(_run.href)) ? 'L' : 'P') : ''))
    }.width('100%').textAlign(alignment).fontColor(muted ? $r('sys.color.font_secondary') : $r('sys.color.font_primary'))
      .fontSize(size).lineHeight(Math.round(size * (strong ? 1.42 : 1.58))).copyOption(CopyOptions.InApp)
  }

  @Builder
  mathBlock(b: MarkdownBlock, index: number) {
    Column() {
      Scroll() {
        Row() {
          if (this.renderMath(b.runs[0]?.text || '', true, this.bodySize).uri) {
            Image(this.renderMath(b.runs[0]?.text || '', true, this.bodySize).uri)
              .width(this.renderMath(b.runs[0]?.text || '', true, this.bodySize).widthVp)
              .height(this.renderMath(b.runs[0]?.text || '', true, this.bodySize).heightVp)
              .objectFit(ImageFit.Contain)
          } else {
            Text(this.renderMath(b.runs[0]?.text || '', true, this.bodySize).fallback || (b.runs[0]?.text || ''))
              .fontSize(this.bodySize)
              .fontStyle(FontStyle.Italic)
              .fontFamily('serif')
              .fontColor($r('sys.color.font_primary'))
              .copyOption(CopyOptions.InApp)
          }
        }.constraintSize({ minWidth: '100%' }).justifyContent(FlexAlign.Center).padding({ left: 10, right: 10, top: 8, bottom: 8 })
      }.width('100%').scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Auto)
    }.width('100%').borderRadius(10).backgroundColor($r('sys.color.comp_background_tertiary'))
      .onClick(() => { void this.copyMathSource(b.runs[0]?.text || '', index); })
  }

  @Builder
  codeBlock(b: MarkdownBlock, index: number) {
    if (b.jsonNodes && b.jsonNodes.length > 0) {
      JsonTreeCard({
        language: b.language,
        summary: b.jsonSummary || '',
        nodes: b.jsonNodes,
        runs: b.runs,
        rawText: b.rawText || b.runs.map((r: MarkdownRun) => r.text).join(''),
        bodySize: this.bodySize,
        available: this.available
      })
    } else {
      Column() {
        Row({ space: 6 }) {
          Text(b.language).fontSize(Math.max(11, this.bodySize - 2)).fontColor($r('sys.color.font_secondary'))
          if (b.tableMeta && !this.isNarrow()) {
            Text(b.tableMeta)
              .fontSize(10.5)
              .fontColor($r('sys.color.font_tertiary'))
              .padding({ left: 6, right: 6, top: 1.5, bottom: 1.5 })
              .borderRadius(999)
              .backgroundColor($r('sys.color.comp_background_primary'))
          }
          Blank()
          if (b.cells && b.cells.length > 1) {
            Row({ space: 2 }) {
              Button('表格', { type: ButtonType.Normal })
                .height(24)
                .padding({ left: 7, right: 7 })
                .borderRadius(5)
                .fontSize(11)
                .fontColor(!this.isCsvShowingSource(index) ? $r('app.color.conversation_link') : $r('sys.color.font_secondary'))
                .backgroundColor(!this.isCsvShowingSource(index) ? $r('sys.color.comp_background_primary') : Color.Transparent)
                .onClick(() => { this.setCsvMode(index, false); })
              Button('源码', { type: ButtonType.Normal })
                .height(24)
                .padding({ left: 7, right: 7 })
                .borderRadius(5)
                .fontSize(11)
                .fontColor(this.isCsvShowingSource(index) ? $r('app.color.conversation_link') : $r('sys.color.font_secondary'))
                .backgroundColor(this.isCsvShowingSource(index) ? $r('sys.color.comp_background_primary') : Color.Transparent)
                .onClick(() => { this.setCsvMode(index, true); })
            }
            .padding(2)
            .borderRadius(7)
            .backgroundColor($r('sys.color.comp_background_secondary'))
          }
          Button(this.copyIndex === index ? this.copyStatus : (this.isNarrow() ? '复制' : '复制代码'), { type: ButtonType.Normal })
            .height(this.bodySize <= 13 ? 30 : 34)
            .fontSize(Math.max(11, this.bodySize - 2))
            .padding({ left: 6, right: 6 })
            .fontColor($r('sys.color.font_secondary'))
            .backgroundColor(Color.Transparent)
            .onClick(() => { void this.copyBlock(b, index); })
        }.width('100%').padding({ left: 10, right: 6, top: 2, bottom: 2 }).alignItems(VerticalAlign.Center)
        Divider().color($r('sys.color.comp_divider'))
        if (b.cells && b.cells.length > 1 && !this.isCsvShowingSource(index)) {
          Column() {
            this.tableBlock(b)
          }.width('100%').padding(6).backgroundColor($r('sys.color.comp_background_primary'))
        } else {
          Scroll() {
            Text() {
              ForEach(b.runs, (run: MarkdownRun) => {
                Span(run.text).fontSize(Math.max(11.5, this.bodySize - 1.5)).fontColor(this.tokens[run.token || ''] || $r('sys.color.font_primary'))
                  .fontStyle(run.token === 'comment' ? FontStyle.Italic : FontStyle.Normal)
              }, (_run: MarkdownRun, i: number) => String(i) + ':' + String(this.bodySize))
            }.fontFamily('monospace').fontSize(Math.max(11.5, this.bodySize - 1.5)).lineHeight(Math.round(Math.max(11.5, this.bodySize - 1.5) * 1.58)).copyOption(CopyOptions.InApp)
          }.width('100%').align(Alignment.Start).scrollable(ScrollDirection.Horizontal).padding({ left: 12, right: 12, top: this.bodySize <= 13 ? 8 : 10, bottom: this.bodySize <= 13 ? 8 : 10 })
        }
      }.width('100%').border({ width: 1, radius: 10, color: $r('sys.color.comp_divider') }).clip(true)
        .backgroundColor($r('sys.color.comp_background_tertiary'))
    }
  }

  @Builder
  tableRows(b: MarkdownBlock, layout: TableLayout) {
    Column() {
      ForEach(b.cells, (row: MarkdownRun[][], index: number) => {
        Row() {
          ForEach(row, (cell: MarkdownRun[], col: number) => {
            Column() {
              this.richText(
                cell,
                layout.cellSize,
                index === 0 && b.cells.length > 1,
                false,
                b.align[col] === 'center' ? TextAlign.Center : b.align[col] === 'right' ? TextAlign.End : TextAlign.Start
              )
            }
            .width(layout.scrollable ? layout.widths[col] : undefined)
            .layoutWeight(layout.scrollable ? 0 : Math.max(1, Math.round(layout.widths[col])))
            .padding({ left: layout.padH, right: layout.padH, top: layout.padV, bottom: layout.padV })
          }, (_cell: MarkdownRun[], col: number) => String(col) + ':' + String(layout.widths[col] || 0) + ':' + String(layout.cellSize) + ':' + String(this.linkVersion))
        }
        .width(layout.scrollable ? layout.totalWidth : '100%')
        .alignItems(VerticalAlign.Top)
        .backgroundColor(index === 0 && b.cells.length > 1 ? $r('sys.color.comp_background_tertiary') : Color.Transparent)
        if (index < b.cells.length - 1) {
          Divider().color($r('sys.color.comp_divider')).width(layout.scrollable ? layout.totalWidth : '100%')
        }
      }, (_row: MarkdownRun[][], index: number) => String(index) + ':' + String(layout.totalWidth) + ':' + String(layout.cellSize))
    }
    .width(layout.scrollable ? layout.totalWidth : '100%')
    .border({ width: 0.8, color: $r('sys.color.comp_divider'), radius: 8 })
    .clip(true)
  }

  @Builder
  tableBlock(b: MarkdownBlock) {
    if (computeTableLayout(b.cells, this.available, this.bodySize).scrollable) {
      Scroll() {
        this.tableRows(b, computeTableLayout(b.cells, this.available, this.bodySize))
      }.width('100%').align(Alignment.Start).scrollable(ScrollDirection.Horizontal).scrollBar(BarState.Auto)
    } else {
      this.tableRows(b, computeTableLayout(b.cells, this.available, this.bodySize))
    }
  }

  @Builder
  imageBlock(b: MarkdownBlock) {
    if (b.imageHref && this.canLink(b.imageHref)) {
      Column({ space: 6 }) {
        if (this.resolveImage(b.imageHref)) {
          Image(this.resolveImage(b.imageHref))
            .width('100%')
            .constraintSize({
              maxWidth: this.isWide() ? 460 : '100%',
              maxHeight: this.bodySize <= 13 ? 160 : this.isWide() ? 300 : 220
            })
            .objectFit(ImageFit.Contain)
            .borderRadius(8)
            .backgroundColor($r('sys.color.comp_background_primary'))
          Row({ space: 6 }) {
            Image(fileIcon(b.imageHref, 'file')).width(14).height(14)
            Text(b.imageAlt || b.imageHref)
              .fontSize(12)
              .fontColor($r('sys.color.font_secondary'))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
            Text('点击放大')
              .fontSize(11.5)
              .fontColor($r('app.color.conversation_link'))
          }.width('100%').alignItems(VerticalAlign.Center)
        } else {
          Row({ space: 7 }) {
            Image(fileIcon(b.imageHref, 'file')).width(18).height(18)
            Text(b.imageAlt || b.imageHref)
              .fontSize(Math.max(12, this.bodySize - 2))
              .fontColor($r('app.color.conversation_link'))
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
            Text('查看图片')
              .fontSize(11.5)
              .fontColor($r('sys.color.font_secondary'))
          }.width('100%').alignItems(VerticalAlign.Center)
        }
      }
      .constraintSize({ maxWidth: this.isWide() ? 480 : '100%' })
      .padding(8)
      .borderRadius(10)
      .border({ width: 1, color: $r('sys.color.comp_divider') })
      .backgroundColor($r('sys.color.comp_background_tertiary'))
      .onClick(() => { if (b.imageHref) this.openLink(b.imageHref); })
    } else {
      this.richText(b.runs, this.bodySize, false, false)
    }
  }

  @Builder
  calloutBlock(b: MarkdownBlock) {
    Column({ space: 6 }) {
      Row({ space: 6 }) {
        SymbolGlyph(getCalloutStyle(b.alertKind || 'note', this.darkMode).symbol)
          .fontSize(this.bodySize <= 13 ? 14 : 16)
          .fontColor([getCalloutStyle(b.alertKind || 'note', this.darkMode).accent])
        Text(b.alertTitle || '说明')
          .fontSize(this.bodySize <= 13 ? 13 : 14)
          .fontWeight(FontWeight.Bold)
          .fontColor(getCalloutStyle(b.alertKind || 'note', this.darkMode).accent)
          .layoutWeight(1)
      }.width('100%').alignItems(VerticalAlign.Center)

      if (b.children && b.children.length > 0) {
        ForEach(b.children, (child: MarkdownBlock, ci: number) => {
          this.renderBlock(child, 10000 + ci)
        }, (child: MarkdownBlock, ci: number) => String(ci) + ':' + child.kind + ':' + String(this.linkVersion) + ':' + (this.darkMode ? 'D' : 'L'))
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 12, right: 12, top: this.bodySize <= 13 ? 8 : 10, bottom: this.bodySize <= 13 ? 8 : 10 })
    .borderRadius(10)
    .backgroundColor(getCalloutStyle(b.alertKind || 'note', this.darkMode).bg)
    .border({
      width: { left: 3.5, top: 0.8, right: 0.8, bottom: 0.8 },
      color: {
        left: getCalloutStyle(b.alertKind || 'note', this.darkMode).accent,
        top: getCalloutStyle(b.alertKind || 'note', this.darkMode).border,
        right: getCalloutStyle(b.alertKind || 'note', this.darkMode).border,
        bottom: getCalloutStyle(b.alertKind || 'note', this.darkMode).border
      }
    })
  }

  @Builder
  detailsBlock(b: MarkdownBlock, index: number) {
    Column({ space: 0 }) {
      Row({ space: 6 }) {
        SymbolGlyph(this.isDetailOpen(index) ? $r('sys.symbol.chevron_down') : $r('sys.symbol.chevron_right'))
          .fontSize(12)
          .fontColor([$r('sys.color.font_secondary')])
        Text(b.summary || '详细信息')
          .fontSize(this.bodySize <= 13 ? 13 : 14)
          .fontWeight(FontWeight.Medium)
          .fontColor($r('sys.color.font_primary'))
          .layoutWeight(1)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .padding({ left: 12, right: 12, top: this.bodySize <= 13 ? 7 : 9, bottom: this.bodySize <= 13 ? 7 : 9 })
      .onClick(() => { this.toggleDetail(index); })

      if (this.isDetailOpen(index) && b.bodyMarkdown) {
        Divider().color($r('sys.color.comp_divider'))
        Column() {
          ChatMarkdown({
            source: b.bodyMarkdown,
            cwd: this.cwd,
            root: this.root,
            bodySize: Math.max(12.5, this.bodySize - 0.5),
            linkVersion: this.linkVersion,
            imageVersion: this.imageVersion,
            canLink: this.canLink,
            openLink: this.openLink,
            resolveImage: this.resolveImage
          })
        }
        .width('100%')
        .padding({ left: 12, right: 12, top: 8, bottom: 10 })
        .backgroundColor($r('sys.color.comp_background_primary'))
      }
    }
    .width('100%')
    .border({ width: 1, radius: 10, color: $r('sys.color.comp_divider') })
    .clip(true)
    .backgroundColor($r('sys.color.comp_background_tertiary'))
  }

  @Builder
  renderBlock(b: MarkdownBlock, blockIndex: number) {
    if (b.kind === 'thematicBreak') {
      Divider().color($r('sys.color.comp_divider'))
    } else if (b.kind === 'math') {
      this.mathBlock(b, blockIndex)
    } else if (b.kind === 'mermaid') {
      MermaidDiagramCard({
        code: b.rawText || '',
        runs: b.runs,
        bodySize: this.bodySize,
        available: this.available
      })
    } else if (b.kind === 'diff') {
      DiffViewCard({
        rows: b.diffRows || [],
        rawText: b.rawText || '',
        title: b.language || 'Diff',
        added: b.diffAdded || 0,
        removed: b.diffRemoved || 0,
        bodySize: this.bodySize,
        available: this.available,
        compact: this.bodySize <= 13
      })
    } else if (b.kind === 'callout') {
      this.calloutBlock(b)
    } else if (b.kind === 'details') {
      this.detailsBlock(b, blockIndex)
    } else if (b.kind === 'image') {
      this.imageBlock(b)
    } else if (b.kind === 'code') {
      this.codeBlock(b, blockIndex)
    } else if (b.kind === 'table') {
      this.tableBlock(b)
    } else if (b.kind === 'footnote') {
      Row({ space: 6 }) {
        Text(b.prefix || '[*]')
          .fontSize(Math.max(11, this.bodySize - 3))
          .fontWeight(FontWeight.Medium)
          .fontColor($r('app.color.conversation_link'))
        Column() {
          this.richText(b.runs, Math.max(12, this.bodySize - 2), false, true)
        }.layoutWeight(1)
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)
      .padding({ left: 8, top: 4, bottom: 2 })
      .border({ width: { left: 2 }, color: $r('sys.color.comp_divider') })
    } else {
      Row({ space: 6 }) {
        if (b.taskChecked !== undefined) {
          SymbolGlyph(b.taskChecked ? $r('sys.symbol.checkmark_square_fill') : $r('sys.symbol.square'))
            .fontSize(this.bodySize)
            .fontColor([b.taskChecked ? $r('app.color.conversation_link') : $r('sys.color.font_tertiary')])
            .margin({ top: 3 })
        } else if (b.prefix) {
          Text(b.prefix).fontSize(this.bodySize).lineHeight(Math.round(this.bodySize * 1.55))
        }
        Column() {
          this.richText(
            b.runs,
            b.kind === 'heading' ? this.headingSize(b.depth || 3) : this.bodySize,
            b.kind === 'heading',
            b.quote || b.taskChecked === true
          )
        }.layoutWeight(1)
      }.width('100%').alignItems(VerticalAlign.Top)
        .padding({
          left: Math.min(b.indent, 5) * (this.bodySize <= 13 ? 12 : 16) + (b.quote ? 10 : (b.prefix || b.taskChecked !== undefined) ? 6 : 0),
          top: b.kind === 'heading' && blockIndex > 0 ? (this.bodySize <= 13 ? 6 : 8) : 0,
          bottom: b.kind === 'paragraph' && !b.prefix ? (this.bodySize <= 13 ? 2 : 4) : 0
        })
        .border({ width: { left: b.quote ? 2 : 0 }, color: $r('sys.color.comp_divider') })
    }
  }

  build() {
    Column({ space: this.bodySize <= 13 ? 4 : 6 }) {
      ForEach(this.blocks, (b: MarkdownBlock, blockIndex: number) => {
        this.renderBlock(b, blockIndex)
      }, (b: MarkdownBlock, blockIndex: number) =>
        String(blockIndex) + ':' + b.kind + ':' + String(this.bodySize) + ':' +
        String(this.linkVersion) + ':' + (this.darkMode ? 'D' : 'L') + ':' +
        (b.kind === 'math' ? ('R' + String(this.mathRasterVersion)) : '') + ':' +
        (b.kind === 'image' ? ('I' + String(this.imageVersion)) : '') + ':' +
        (b.kind === 'details' ? (this.isDetailOpen(blockIndex) ? 'O' : 'C') : '') + ':' +
        (b.kind === 'code' && b.cells && b.cells.length > 1 ? (this.isCsvShowingSource(blockIndex) ? 'S' : 'T') : '') + ':' +
        ((b.kind === 'table' || b.kind === 'diff' || b.kind === 'mermaid' || b.kind === 'image' || b.kind === 'code') ? String(Math.round(this.available / 12)) : '')
      )
    }.width('100%').alignItems(HorizontalAlign.Start).onAreaChange((_old: Area, now: Area) => {
      const w = Number(now.width);
      if (w > 0 && Math.abs(w - this.available) >= 2) this.available = w;
    })
  }
}
