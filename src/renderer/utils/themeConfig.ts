// Warp Terminal 官方主题配色（来自 warpdotdev/themes 仓库）

export interface ThemeColors {
  bgPrimary: string
  bgSecondary: string
  bgTertiary: string
  bgHover: string
  textPrimary: string
  textSecondary: string
  textMuted: string
  textPlaceholder: string
  accent: string
  accentGreen: string
  border: string
  borderSubtle: string
}

export interface XtermThemeColors {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
  selectionBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

export const themes: Record<string, { ui: ThemeColors; xterm: XtermThemeColors }> = {
  light: {
    ui: {
      bgPrimary: '#ffffff',
      bgSecondary: '#f8f8f8',
      bgTertiary: '#f5f5f5',
      bgHover: '#efefef',
      textPrimary: '#111111',
      textSecondary: '#333333',
      textMuted: '#666666',
      textPlaceholder: '#999999',
      accent: '#0169cc',
      accentGreen: '#10a778',
      border: '#e5e5e5',
      borderSubtle: '#f0f0f0',
    },
    xterm: {
      background: '#ffffff',
      foreground: '#111111',
      cursor: '#111111',
      cursorAccent: '#ffffff',
      selectionBackground: 'rgba(0, 194, 255, 0.15)',
      // 浅色主题的 ANSI 调色板：全部按「白底可读」调过。
      // 原先 yellow=#a89c14、white=#e0e0e0 这类亮色系在白底上几乎看不清 ——
      // PSReadLine 正是用 yellow 画命令名、用灰色画 ghost 建议，
      // 结果就是命令和补全提示都糊在背景里。
      black: '#1a1a1a',
      red: '#c02828',
      green: '#0a7f52',
      yellow: '#8a5a00',      // 暗琥珀：白底上清晰，仍保留"命令名"的语义色
      blue: '#0060b0',
      magenta: '#8b2f8b',
      cyan: '#0f7c8c',
      white: '#4a4a4a',       // 白底下不能真用白色，改为中灰（多数 CLI 用它当正文色）
      brightBlack: '#5c5c5c', // ghost/次要文本：够深才看得清
      brightRed: '#d92020',
      brightGreen: '#0b8553',
      brightYellow: '#9c6500',
      brightBlue: '#0072d6',
      brightMagenta: '#a03aa0',
      brightCyan: '#0d7180',
      brightWhite: '#1a1a1a', // 常被用作"高亮正文"，白底应为近黑
    },
  },
  dark: {
    ui: {
      bgPrimary: '#19191a',
      bgSecondary: '#111111',
      bgTertiary: '#1a1a1a',
      bgHover: '#2a2a2a',
      textPrimary: '#ffffff',
      textSecondary: '#e0e0e0',
      textMuted: '#999999',
      textPlaceholder: '#666666',
      accent: '#83b9ee',
      accentGreen: '#b4fa72',
      border: '#333333',
      borderSubtle: '#222222',
    },
    xterm: {
      background: '#19191a',
      foreground: '#ffffff',
      cursor: '#ffffff',
      cursorAccent: '#19191a',
      selectionBackground: 'rgba(0, 194, 255, 0.25)',
      black: '#616161',
      red: '#ff8272',
      green: '#b4fa72',
      yellow: '#fefdc2',
      blue: '#a5d5fe',
      magenta: '#ff8ffd',
      cyan: '#d0d1fe',
      white: '#f1f1f1',
      brightBlack: '#8e8e8e',
      brightRed: '#ffc4bd',
      brightGreen: '#d6fcb9',
      brightYellow: '#fefdd5',
      brightBlue: '#c1e3fe',
      brightMagenta: '#ffb1fe',
      brightCyan: '#e5e6fe',
      brightWhite: '#feffff',
    },
  },
}

export type ThemeName = keyof typeof themes
