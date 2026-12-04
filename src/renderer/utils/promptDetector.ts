// Prompt 检测器：识别各种 shell 的命令提示符模式，用于分割 Block

export interface PromptMatch {
  fullMatch: string
  cwd: string       // 提取到的工作目录
  shell: string     // 检测到的 shell 类型
  lineIndex: number // 在哪一行匹配到
}

// PowerShell prompt: "PS C:\Users\example-user>" or "PS C:\>" or "PS>"
const PS_PROMPT = /^PS\s+([A-Z]:\\[^>]*?)>\s*$/

// CMD prompt: "C:\Users\example-user>" or "D:\path>"
const CMD_PROMPT = /^([A-Z]:\\[^>]*?)>\s*$/

// Bash/Zsh: "user@host:~/path$" or "user@host ~/path $" or "~ $"
const BASH_PROMPT = /^(?:[\w-]+@[\w.-]+[:\s])?([~\/][^\$#]*?)[\$#]\s*$/

// Simple prompt: "$ " or "# " or "> "
const SIMPLE_PROMPT = /^[\$#>]\s*$/

// Oh-my-posh / Starship style prompt。
// 原实现 /[❯›>]\s*$/ 过于宽松：任何以 '>' 结尾的输出行都会被误判为提示符，
// 例如 XML/HTML 片段（"<div>"）、`git log --graph` 输出、"press >" 之类说明文字，
// 都会导致 Block 在错误位置被切断。
// 收紧为：只认 ❯ / › 这两个 starship/omp 专用符号（'>' 已由 PS/CMD/SIMPLE 覆盖），
// 且要求符号前是行首或空白，避免 "a>b" 这类正文命中。
const FANCY_PROMPT = /(?:^|\s)[❯›]\s*$/

const PATTERNS = [
  { regex: PS_PROMPT, shell: 'powershell' },
  { regex: CMD_PROMPT, shell: 'cmd' },
  { regex: BASH_PROMPT, shell: 'bash' },
  { regex: SIMPLE_PROMPT, shell: 'unknown' },
  { regex: FANCY_PROMPT, shell: 'fancy' },
]

export function detectPrompt(line: string): PromptMatch | null {
  const trimmed = line.replace(/\x1b\[[0-9;]*m/g, '').trim() // strip ANSI
  for (const { regex, shell } of PATTERNS) {
    const m = trimmed.match(regex)
    if (m) {
      return {
        fullMatch: trimmed,
        cwd: m[1] || '~',
        shell,
        lineIndex: 0,
      }
    }
  }
  return null
}

export interface Block {
  id: number
  command: string       // 用户输入的命令
  output: string        // 命令输出
  cwd: string           // 工作目录
  startTime: number     // 开始时间戳
  endTime?: number      // 结束时间戳
  shell: string
}

export class BlockParser {
  private blocks: Block[] = []
  private currentOutput: string[] = []
  private lastPromptCwd: string = '~'
  private lastPromptShell: string = 'unknown'
  private commandStartTime: number = Date.now()
  private waitingForCommand: boolean = true
  private currentCommand: string = ''
  private onBlocksChange?: (blocks: Block[]) => void
  // 每个 pane 独立计数，避免此前模块级全局计数器带来的跨实例语义混乱
  private idCounter = 0
  // 单个 block 的输出行数上限，防长时间 tail/watch 把内存吃满
  private static readonly MAX_OUTPUT_LINES = 2000

  constructor(onChange?: (blocks: Block[]) => void) {
    this.onBlocksChange = onChange
  }

  getBlocks(): Block[] {
    return this.blocks
  }

  // 处理 PTY 输出数据（逐行）
  processLine(line: string): void {
    const prompt = detectPrompt(line)

    if (prompt) {
      // 检测到新 prompt — 关闭上一个 block
      if (!this.waitingForCommand && this.currentCommand) {
        const block: Block = {
          id: this.idCounter++,
          command: this.currentCommand,
          output: this.currentOutput.join('\n'),
          cwd: this.lastPromptCwd,
          startTime: this.commandStartTime,
          endTime: Date.now(),
          shell: this.lastPromptShell,
        }
        this.blocks.push(block)
        // 保留最近 100 个 blocks
        if (this.blocks.length > 100) this.blocks.shift()
        this.onBlocksChange?.(this.blocks.slice())
      }

      // 重置状态，等待下一条命令
      this.lastPromptCwd = prompt.cwd
      this.lastPromptShell = prompt.shell
      this.currentOutput = []
      this.currentCommand = ''
      this.waitingForCommand = true
      this.commandStartTime = Date.now()
    } else if (this.waitingForCommand) {
      // prompt 后第一行非空内容是命令本身
      const trimmed = line.replace(/\x1b\[[0-9;]*m/g, '').trim()
      if (trimmed) {
        this.currentCommand = trimmed
        this.waitingForCommand = false
        this.commandStartTime = Date.now()
      }
    } else {
      // 命令输出
      if (this.currentOutput.length < BlockParser.MAX_OUTPUT_LINES) {
        this.currentOutput.push(line)
      } else if (this.currentOutput.length === BlockParser.MAX_OUTPUT_LINES) {
        this.currentOutput.push('... (output truncated)')
      }
    }
  }

  // 处理 PTY 原始数据（含多行）
  /**
   * 处理 PTY 原始数据流。
   *
   * 相比原实现修了两个问题：
   * 1) 跨 chunk 分行：PTY 数据是任意切分的字节流，一行可能横跨两次回调。
   *    原实现直接 split 会把半行当成完整行，导致 prompt 检测漏判/误判。
   *    现在保留未完结的尾部到 pendingLine，等下次数据到达再拼接。
   * 2) \r 覆盖：npm/pip/curl 等用 "\r" 回到行首重绘进度条。原实现把每次刷新
   *    都当作新的一行 push，一个 npm install 能产生几百行垃圾输出。
   *    现在按 \r 分段，同一行内只保留最后一段（即最终态）。
   */
  private pendingLine = ''

  processData(data: string): void {
    if (!data) return
    const buf = this.pendingLine + data
    // 用 \n 切分为「已完结的行」+「尚未完结的尾部」
    const segments = buf.split('\n')
    this.pendingLine = segments.pop() ?? ''

    for (const seg of segments) {
      // 去掉行尾 \r，再处理行内 \r 覆盖：取最后一次重绘的内容
      const parts = seg.replace(/\r$/, '').split('\r')
      const line = parts.length > 1 ? parts[parts.length - 1] : parts[0]
      if (line.trim() || !this.waitingForCommand) {
        this.processLine(line)
      }
    }

    // pendingLine 过长（例如一直没换行的进度输出）时，防止无界增长
    if (this.pendingLine.length > 8192) {
      this.pendingLine = this.pendingLine.slice(-1024)
    }
  }

  reset(): void {
    this.blocks = []
    this.currentOutput = []
    this.currentCommand = ''
    this.waitingForCommand = true
    this.pendingLine = ''
    this.idCounter = 0
    this.onBlocksChange?.([])
  }
}
