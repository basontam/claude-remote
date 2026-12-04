import { fileIcon } from '../services/FileType';
import { pasteboard } from '@kit.BasicServicesKit';
import { chatMarkdown, MarkdownBlock, MarkdownRun } from '../desktop/references';

export const CHAT_BODY_SIZE: number = 16;

@Component
export struct ChatMarkdown {
  @Prop @Watch('parse') source: string = '';
  @Prop cwd: string = '';
  @Prop root: string = '';
  @Prop bodySize: number = CHAT_BODY_SIZE;
  @State available: number = 0;
  @State copyIndex: number = -1;
  @State copyStatus: string = '';
  openLink: (href:string) => void = () => {};
  @State blocks: MarkdownBlock[] = [];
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

  @Builder
  richText(runs:MarkdownRun[], size:number, strong:boolean, muted:boolean, alignment:TextAlign=TextAlign.Start) {
    Text() {
      ForEach(runs,(run:MarkdownRun) => {
        if (run.href) {
          ImageSpan(fileIcon(run.href.split(/[?#]/)[0].replace(/:\d+(?::\d+)?$/,''))).width(size).height(size)
            .verticalAlign(ImageSpanAlignment.CENTER).margin({right:3}).onClick(() => this.openLink(run.href!))
          Span(run.text).fontColor($r('app.color.conversation_link')).decoration({type:TextDecorationType.Underline,color:$r('app.color.conversation_link')})
            .fontWeight(strong || run.bold ? FontWeight.Bold : FontWeight.Normal)
            .fontFamily(run.code ? 'monospace' : 'sans-serif').fontStyle(run.italic ? FontStyle.Italic : FontStyle.Normal)
            .onClick(() => this.openLink(run.href!))
        } else {
          Span(run.text).fontWeight(strong || run.bold ? FontWeight.Bold : FontWeight.Normal)
            .fontStyle(run.italic ? FontStyle.Italic : FontStyle.Normal)
            .fontFamily(run.code ? 'monospace' : 'sans-serif')
            .decoration({type:run.strike ? TextDecorationType.LineThrough : TextDecorationType.None})
            .textBackgroundStyle({color:run.code ? $r('sys.color.comp_background_tertiary') : Color.Transparent,radius:3})
        }
      },(_run:MarkdownRun,i:number) => String(i))
    }.width('100%').textAlign(alignment).fontColor(muted ? $r('sys.color.font_secondary') : $r('sys.color.font_primary'))
      .fontSize(size).lineHeight(Math.round(size*(strong ? 1.45 : 1.65))).copyOption(CopyOptions.InApp)
  }
  @Builder
  codeBlock(b:MarkdownBlock,index:number) {
    Column() {
      Row() {
        Text(b.language).fontSize(Math.max(11, this.bodySize - 3)).fontColor($r('sys.color.font_secondary')).layoutWeight(1)
        Button(this.copyIndex===index ? this.copyStatus : '复制代码',{type:ButtonType.Normal}).height(this.bodySize <= 13 ? 30 : 36).fontSize(Math.max(11, this.bodySize - 3))
          .padding({left:8,right:8}).fontColor($r('sys.color.font_secondary')).backgroundColor(Color.Transparent)
          .onClick(() => { this.copyBlock(b,index); })
      }.width('100%').padding({left:12,right:4})
      Divider().color($r('sys.color.comp_divider'))
      Scroll() {
        Text() {
          ForEach(b.runs,(run:MarkdownRun) => {
            Span(run.text).fontColor(this.tokens[run.token || ''] || $r('sys.color.font_primary'))
              .fontStyle(run.token==='comment' ? FontStyle.Italic : FontStyle.Normal)
          },(_run:MarkdownRun,i:number) => String(i))
        }.fontFamily('monospace').fontSize(Math.max(12, this.bodySize - 2)).lineHeight(Math.round(Math.max(12, this.bodySize - 2) * 1.6)).copyOption(CopyOptions.InApp)
      }.width('100%').align(Alignment.Start).scrollable(ScrollDirection.Horizontal).padding({left:12,right:12,top:this.bodySize <= 13 ? 8 : 10,bottom:this.bodySize <= 13 ? 8 : 10})
    }.width('100%').border({width:1,radius:10,color:$r('sys.color.comp_divider')}).clip(true)
      .backgroundColor($r('sys.color.comp_background_tertiary'))
  }
  build() {
    Column({space:6}) {
      ForEach(this.blocks,(b:MarkdownBlock,blockIndex:number) => {
        if (b.kind==='thematicBreak') {
          Divider().color($r('sys.color.comp_divider'))
        } else if (b.kind==='code') {
          this.codeBlock(b,blockIndex)
        } else if (b.kind==='table') {
          Scroll() {
            Column() {
              ForEach(b.cells,(row:MarkdownRun[][],index:number) => {
                Row() {
                  ForEach(row,(cell:MarkdownRun[],col:number) => {
                    Column() { this.richText(cell,Math.max(12, this.bodySize - 1),index===0,index===0,b.align[col]==='center' ? TextAlign.Center : b.align[col]==='right' ? TextAlign.End : TextAlign.Start) }
                      .width(Math.max(this.bodySize <= 13 ? 88 : 104,this.available/Math.max(1,b.cells[0].length))).padding({left:this.bodySize <= 13 ? 8 : 10,right:this.bodySize <= 13 ? 8 : 10,top:this.bodySize <= 13 ? 5 : 7,bottom:this.bodySize <= 13 ? 5 : 7})
                  })
                }.alignItems(VerticalAlign.Top).backgroundColor(index===0 ? $r('sys.color.comp_background_tertiary') : Color.Transparent)
                Divider().color($r('sys.color.comp_divider'))
              })
            }
          }.width('100%').align(Alignment.Start).scrollable(ScrollDirection.Horizontal)
        } else {
          Row({space:6}) {
            if (b.prefix) { Text(b.prefix).fontSize(this.bodySize).lineHeight(Math.round(this.bodySize * 1.55)) }
            Column() {
              this.richText(b.runs,b.kind==='heading' ? (b.depth===1 ? this.bodySize + 4 : b.depth===2 ? this.bodySize + 2 : this.bodySize) : this.bodySize,b.kind==='heading',b.quote)
            }.layoutWeight(1)
          }.width('100%').alignItems(VerticalAlign.Top).padding({left:Math.min(b.indent,5)*16+(b.quote ? 12 : b.prefix ? 8 : 0),top:b.kind==='heading' && blockIndex>0 ? 8 : 0,bottom:b.kind==='paragraph' && !b.prefix ? 4 : 0})
            .border({width:{left:b.quote ? 2 : 0},color:$r('sys.color.comp_divider')})
        }
      })
    }.width('100%').alignItems(HorizontalAlign.Start).onAreaChange((_old:Area,now:Area) => { this.available=Number(now.width); })
  }
}
