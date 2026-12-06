import { fileIcon } from '../services/FileType';
import { pasteboard } from '@kit.BasicServicesKit';
import { common } from '@kit.AbilityKit';
import { chatMarkdown, MarkdownBlock, MarkdownRun } from '../desktop/references';
import { renderMathForArkUI, RenderedMath } from '../services/MathCache';

export const CHAT_BODY_SIZE: number = 16;

interface TableLayout {
  scrollable: boolean;
  widths: number[];
  totalWidth: number;
  cellSize: number;
  padH: number;
  padV: number;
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

@Component
export struct ChatMarkdown {
  @Prop @Watch('parse') source: string = '';
  @Prop cwd: string = '';
  @Prop root: string = '';
  @Prop bodySize: number = CHAT_BODY_SIZE;
  @Prop linkVersion: number = 0;
  @StorageProp('darkMode') darkMode: boolean = false;
  @State available: number = 0;
  @State copyIndex: number = -1;
  @State copyStatus: string = '';
  openLink: (href:string) => void = () => {};
  canLink: (href:string) => boolean = () => true;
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
  private parse(): void { this.blocks = chatMarkdown(this.source,this.cwd,this.root); this.copyIndex=-1; }

  private readonly tokens:Record<string,Resource> = {
    'comment':$r('app.color.syntax_comment'),
    'keyword':$r('app.color.syntax_keyword'),
    'string':$r('app.color.syntax_string'),
    'number':$r('app.color.syntax_number'),
    'type':$r('app.color.syntax_type'),
    'fn':$r('app.color.syntax_fn'),
    'key':$r('app.color.syntax_key'),
    'diff-add':$r('app.color.syntax_diff_add'),
    'diff-del':$r('app.color.syntax_diff_del'),
    'diff-meta':$r('app.color.syntax_diff_meta')
  };
  private async copyBlock(b:MarkdownBlock,index:number):Promise<void> {
    this.copyIndex=index;
    try {
      await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN,b.runs.map((r:MarkdownRun) => r.text).join('')));
      this.copyStatus='已复制';
    } catch { this.copyStatus='复制失败'; }
  }

  private headingSize(depth: number): number {
    if (this.bodySize <= 13) {
      return depth === 1 ? this.bodySize + 3 : depth === 2 ? this.bodySize + 1 : this.bodySize;
    }
    return depth === 1 ? this.bodySize + 4 : depth === 2 ? this.bodySize + 2 : this.bodySize;
  }

  @Builder
  richText(runs:MarkdownRun[], size:number, strong:boolean, muted:boolean, alignment:TextAlign=TextAlign.Start) {
    Text() {
      ForEach(runs,(run:MarkdownRun) => {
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
        } else if (run.href && this.canLink(run.href)) {
          ImageSpan(fileIcon(run.href.split(/[?#]/)[0].replace(/:\d+(?::\d+)?$/,''))).width(size).height(size)
            .verticalAlign(ImageSpanAlignment.CENTER).margin({right:3}).onClick(() => this.openLink(run.href!))
          Span(run.text).fontSize(size).fontColor($r('app.color.conversation_link')).decoration({type:TextDecorationType.Underline,color:$r('app.color.conversation_link')})
            .fontWeight(strong || run.bold ? FontWeight.Bold : FontWeight.Normal)
            .fontFamily(run.code ? 'monospace' : 'sans-serif').fontStyle(run.italic ? FontStyle.Italic : FontStyle.Normal)
            .onClick(() => this.openLink(run.href!))
        } else {
          Span(run.text).fontSize(size).fontWeight(strong || run.bold ? FontWeight.Bold : FontWeight.Normal)
            .fontStyle(run.italic ? FontStyle.Italic : FontStyle.Normal)
            .fontFamily(run.code ? 'monospace' : 'sans-serif')
            .decoration({type:run.strike ? TextDecorationType.LineThrough : TextDecorationType.None})
            .textBackgroundStyle({color:run.code ? $r('sys.color.comp_background_tertiary') : Color.Transparent,radius:3})
        }
      },(_run:MarkdownRun,i:number) => String(i) + ':' + String(size) + ':' + (_run.math ? ('M' + (this.darkMode ? '1' : '0')) : '') + ':' + (_run.href ? (this.canLink(_run.href) ? 'L' : 'P') : ''))
    }.width('100%').textAlign(alignment).fontColor(muted ? $r('sys.color.font_secondary') : $r('sys.color.font_primary'))
      .fontSize(size).lineHeight(Math.round(size*(strong ? 1.42 : 1.58))).copyOption(CopyOptions.InApp)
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
  codeBlock(b:MarkdownBlock,index:number) {
    Column() {
      Row() {
        Text(b.language).fontSize(Math.max(11, this.bodySize - 2)).fontColor($r('sys.color.font_secondary')).layoutWeight(1)
        Button(this.copyIndex===index ? this.copyStatus : '复制代码',{type:ButtonType.Normal}).height(this.bodySize <= 13 ? 30 : 36).fontSize(Math.max(11, this.bodySize - 2))
          .padding({left:8,right:8}).fontColor($r('sys.color.font_secondary')).backgroundColor(Color.Transparent)
          .onClick(() => { this.copyBlock(b,index); })
      }.width('100%').padding({left:12,right:4})
      Divider().color($r('sys.color.comp_divider'))
      Scroll() {
        Text() {
          ForEach(b.runs,(run:MarkdownRun) => {
            Span(run.text).fontSize(Math.max(11.5, this.bodySize - 1.5)).fontColor(this.tokens[run.token || ''] || $r('sys.color.font_primary'))
              .fontStyle(run.token==='comment' ? FontStyle.Italic : FontStyle.Normal)
          },(_run:MarkdownRun,i:number) => String(i) + ':' + String(this.bodySize))
        }.fontFamily('monospace').fontSize(Math.max(11.5, this.bodySize - 1.5)).lineHeight(Math.round(Math.max(11.5, this.bodySize - 1.5) * 1.58)).copyOption(CopyOptions.InApp)
      }.width('100%').align(Alignment.Start).scrollable(ScrollDirection.Horizontal).padding({left:12,right:12,top:this.bodySize <= 13 ? 8 : 10,bottom:this.bodySize <= 13 ? 8 : 10})
    }.width('100%').border({width:1,radius:10,color:$r('sys.color.comp_divider')}).clip(true)
      .backgroundColor($r('sys.color.comp_background_tertiary'))
  }

  @Builder
  tableRows(b: MarkdownBlock, layout: TableLayout) {
    Column() {
      ForEach(b.cells,(row:MarkdownRun[][],index:number) => {
        Row() {
          ForEach(row,(cell:MarkdownRun[],col:number) => {
            Column() {
              this.richText(
                cell,
                layout.cellSize,
                index===0,
                false,
                b.align[col]==='center' ? TextAlign.Center : b.align[col]==='right' ? TextAlign.End : TextAlign.Start
              )
            }
            .width(layout.scrollable ? layout.widths[col] : undefined)
            .layoutWeight(layout.scrollable ? 0 : Math.max(1, Math.round(layout.widths[col])))
            .padding({left:layout.padH,right:layout.padH,top:layout.padV,bottom:layout.padV})
          },(_cell:MarkdownRun[],col:number) => String(col) + ':' + String(layout.widths[col] || 0) + ':' + String(layout.cellSize) + ':' + String(this.linkVersion))
        }
        .width(layout.scrollable ? layout.totalWidth : '100%')
        .alignItems(VerticalAlign.Top)
        .backgroundColor(index===0 ? $r('sys.color.comp_background_tertiary') : Color.Transparent)
        if (index < b.cells.length - 1) {
          Divider().color($r('sys.color.comp_divider')).width(layout.scrollable ? layout.totalWidth : '100%')
        }
      },(_row:MarkdownRun[][],index:number) => String(index) + ':' + String(layout.totalWidth) + ':' + String(layout.cellSize))
    }
    .width(layout.scrollable ? layout.totalWidth : '100%')
    .border({width:0.8,color:$r('sys.color.comp_divider'),radius:8})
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

  build() {
    Column({space:this.bodySize <= 13 ? 4 : 6}) {
      ForEach(this.blocks,(b:MarkdownBlock,blockIndex:number) => {
        if (b.kind==='thematicBreak') {
          Divider().color($r('sys.color.comp_divider'))
        } else if (b.kind==='math') {
          this.mathBlock(b,blockIndex)
        } else if (b.kind==='code') {
          this.codeBlock(b,blockIndex)
        } else if (b.kind==='table') {
          this.tableBlock(b)
        } else {
          Row({space:6}) {
            if (b.prefix) { Text(b.prefix).fontSize(this.bodySize).lineHeight(Math.round(this.bodySize * 1.55)) }
            Column() {
              this.richText(b.runs,b.kind==='heading' ? this.headingSize(b.depth || 3) : this.bodySize,b.kind==='heading',b.quote)
            }.layoutWeight(1)
          }.width('100%').alignItems(VerticalAlign.Top).padding({left:Math.min(b.indent,5)*(this.bodySize <= 13 ? 12 : 16)+(b.quote ? 10 : b.prefix ? 6 : 0),top:b.kind==='heading' && blockIndex>0 ? (this.bodySize <= 13 ? 6 : 8) : 0,bottom:b.kind==='paragraph' && !b.prefix ? (this.bodySize <= 13 ? 2 : 4) : 0})
            .border({width:{left:b.quote ? 2 : 0},color:$r('sys.color.comp_divider')})
        }
      },(b:MarkdownBlock,blockIndex:number) => String(blockIndex) + ':' + b.kind + ':' + String(this.bodySize) + ':' + String(this.linkVersion) + ':' + (this.darkMode ? 'D' : 'L') + ':' + (b.kind==='table' ? String(Math.round(this.available / 8)) : ''))
    }.width('100%').alignItems(HorizontalAlign.Start).onAreaChange((_old:Area,now:Area) => {
      const w = Number(now.width);
      if (w > 0 && Math.abs(w - this.available) >= 2) this.available = w;
    })
  }
}
