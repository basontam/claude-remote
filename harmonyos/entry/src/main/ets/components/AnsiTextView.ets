import { AnsiSegment, AnsiStyle, hasAnsiCodes, parseAnsiSegments } from '../desktop/references';

const LIGHT_FG_PALETTE: string[] = [
  '#374151', '#C53030', '#15803D', '#A16207', '#1D4ED8', '#9333EA', '#0E7490', '#6B7280',
  '#6B7280', '#DC2626', '#16A34A', '#CA8A04', '#2563EB', '#A855F7', '#0891B2', '#111827'
];

const DARK_FG_PALETTE: string[] = [
  '#9CA3AF', '#F87171', '#4ADE80', '#FBBF24', '#60A5FA', '#C084FC', '#22D3EE', '#D1D5DB',
  '#9CA3AF', '#FCA5A5', '#86EFAC', '#FDE047', '#93C5FD', '#D8B4FE', '#67E8F9', '#F9FAFB'
];

const BG_PALETTE: string[] = [
  '#33374151', '#33DC2626', '#3316A34A', '#33CA8A04', '#332563EB', '#339333EA', '#330891B2', '#339CA3AF',
  '#3D6B7280', '#40EF4444', '#4022C55E', '#40EAB308', '#403B82F6', '#40A855F7', '#4006B6D4', '#4DE5E7EB'
];

@Component
export struct AnsiTextView {
  @Prop text: string = '';
  @Prop fontSize: number = 12;
  @Prop lineHeight: number = 18;
  @Prop failed: boolean = false;
  @StorageProp('darkMode') darkMode: boolean = false;

  private segments(): AnsiSegment[] {
    if (!this.text) return [];
    if (!hasAnsiCodes(this.text)) {
      return [{ text: this.text, style: {} }];
    }
    return parseAnsiSegments(this.text);
  }

  private fgColor(style: AnsiStyle): ResourceColor {
    if (style.fgHex) return style.fgHex;
    if (style.fgPalette !== undefined && style.fgPalette >= 0 && style.fgPalette < 16) {
      return this.darkMode ? DARK_FG_PALETTE[style.fgPalette] : LIGHT_FG_PALETTE[style.fgPalette];
    }
    if (style.dim) return $r('sys.color.font_tertiary');
    return this.failed ? '#D9534F' : $r('sys.color.font_primary');
  }

  private bgColor(style: AnsiStyle): ResourceColor {
    if (style.bgHex) return style.bgHex;
    if (style.bgPalette !== undefined && style.bgPalette >= 0 && style.bgPalette < 16) {
      return BG_PALETTE[style.bgPalette];
    }
    return Color.Transparent;
  }

  private decorationType(style: AnsiStyle): TextDecorationType {
    if (style.underline) return TextDecorationType.Underline;
    if (style.strike) return TextDecorationType.LineThrough;
    return TextDecorationType.None;
  }

  build() {
    Text() {
      ForEach(this.segments(), (seg: AnsiSegment) => {
        Span(seg.text)
          .fontSize(this.fontSize)
          .fontFamily('monospace')
          .fontColor(this.fgColor(seg.style))
          .fontWeight(seg.style.bold ? FontWeight.Bold : FontWeight.Normal)
          .fontStyle(seg.style.italic ? FontStyle.Italic : FontStyle.Normal)
          .decoration({ type: this.decorationType(seg.style) })
          .textBackgroundStyle({ color: this.bgColor(seg.style), radius: 2 })
      }, (_seg: AnsiSegment, idx: number) => String(idx) + ':' + (this.darkMode ? 'D' : 'L') + ':' + String(this.fontSize))
    }
    .fontFamily('monospace')
    .fontSize(this.fontSize)
    .lineHeight(this.lineHeight)
    .copyOption(CopyOptions.InApp)
    .width('100%')
  }
}
