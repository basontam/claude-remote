import React from 'react'
import { fileKind } from './FileTypeIcon'
import { isMarkdownPath } from '../utils/codeHighlight'
import CodePreviewPane from './CodePreviewPane'
import MarkdownPreviewPane, { type ResolvePreviewImage } from './MarkdownPreviewPane'
import ExcelViewer from './ExcelViewer'
import PdfViewer from './PdfViewer'
import MediaViewer from './MediaViewer'
import WordViewer from './WordViewer'
import PptxViewer from './PptxViewer'

interface Props {
  line?: number
  remote?: boolean
  embedded?: boolean
  fullscreen?: boolean
  onToggleFullscreen?: () => void
  onOpenRelativePath?: (relativePath: string) => void
  resolveImage?: ResolvePreviewImage
  copyPath?: string
  filePath: string
  onClose?: () => void
}

export default function SmartPreview({
  remote,
  embedded,
  fullscreen,
  onToggleFullscreen,
  onOpenRelativePath,
  resolveImage,
  copyPath,
  line,
  filePath,
  onClose,
}: Props) {
  if (!filePath) {
    return (
      <div className="h-full flex items-center justify-center text-text-muted text-sm bg-term-bg">
        <div className="text-center">
          <div>从文件树选择要预览的文件</div>
          <div className="text-xs text-text-muted mt-2 px-3">
            支持文本、代码、Office 文档、PDF、图片和常见音视频
          </div>
        </div>
      </div>
    )
  }

  const fileName = filePath.split(/[\\/]/).pop() || filePath
  const ext = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : ''

  // 通用 Header（可关闭按钮）
  const Header = ({ kind, badge }: { kind: string; badge?: string }) => embedded?null:(
    <div className="flex items-center justify-between px-3 py-2 border-b border-border-subtle bg-sidebar-bg flex-shrink-0">
      <div className="flex items-center gap-2 min-w-0">


        <span className="text-xs text-text-secondary truncate" title={filePath}>{fileName}</span>
        <span className="text-xs text-accent bg-accent/10 px-1.5 py-0.5 rounded flex-shrink-0">{badge || kind}</span>
      </div>
      {onClose && (
        <button
          onClick={onClose}
          className="text-text-muted hover:text-text-primary text-sm w-6 h-6 flex items-center justify-center rounded hover:bg-sidebar-hover flex-shrink-0"
          title="关闭文件预览" aria-label="关闭文件预览"
        >✕</button>
      )}
    </div>
  )

  // Excel
  if (['xlsx', 'xls', 'xlsm', 'csv', 'ods'].includes(ext)) {
    return (
      <div className="h-full flex flex-col bg-term-bg">
        <Header kind="电子表格" badge={ext.toUpperCase()} />
        <div className="flex-1 overflow-hidden">
          <ExcelViewer filePath={filePath} />
        </div>
      </div>
    )
  }

  // PDF
  if (ext === 'pdf') {
    return (
      <div className="h-full flex flex-col bg-term-bg">
        <Header kind="PDF" badge="PDF" />
        <div className="flex-1 overflow-hidden">
          <PdfViewer filePath={filePath} />
        </div>
      </div>
    )
  }

  // Word (docx)
  if (ext === 'docx' || ext === 'doc') {
    return (
      <div className="h-full flex flex-col bg-term-bg">
        <Header kind="文档" badge={ext.toUpperCase()} />
        <div className="flex-1 overflow-hidden">
          {ext === 'docx' ? (
            <WordViewer filePath={filePath} textOnly={remote}/>
          ) : (
            <div className="p-6 text-center text-text-muted text-sm">
              <div className="mb-2">旧版 .doc 文件无法在这里预览</div>
              <div className="text-text-placeholder">可用 Word 打开，或另存为 .docx 后预览。</div>
            </div>
          )}
        </div>
      </div>
    )
  }

  // PowerPoint (pptx)
  if (ext === 'pptx' || ext === 'ppt') {
    return (
      <div className="h-full flex flex-col bg-term-bg">
        <Header kind="演示文稿" badge={ext.toUpperCase()} />
        <div className="flex-1 overflow-hidden">
          {ext === 'pptx' ? (
            <PptxViewer filePath={filePath} />
          ) : (
            <div className="p-6 text-center text-text-muted text-sm">
              <div className="mb-2">旧版 .ppt 文件无法在这里预览</div>
              <div className="text-text-placeholder">可用 PowerPoint 打开，或另存为 .pptx 后预览。</div>
            </div>
          )}
        </div>
      </div>
    )
  }

  // 图片
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'].includes(ext)) {
    return (
      <div className="h-full flex flex-col bg-term-bg">
        <Header kind="图片" badge={ext.toUpperCase()} />
        <div className="flex-1 overflow-hidden">
          <MediaViewer filePath={filePath} kind="image" />
        </div>
      </div>
    )
  }

  // 视频
  if (['mp4', 'webm', 'mov', 'mkv', 'avi'].includes(ext)) {
    return (
      <div className="h-full flex flex-col bg-term-bg">
        <Header kind="视频" badge={ext.toUpperCase()} />
        <div className="flex-1 overflow-hidden">
          <MediaViewer filePath={filePath} kind="video" />
        </div>
      </div>
    )
  }

  // 音频
  if (['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac'].includes(ext)) {
    return (
      <div className="h-full flex flex-col bg-term-bg">
        <Header kind="音频" badge={ext.toUpperCase()} />
        <div className="flex-1 overflow-hidden">
          <MediaViewer filePath={filePath} kind="audio" />
        </div>
      </div>
    )
  }

  const kind = fileKind(fileName)
  if (['word', 'sheet', 'slides', 'windows', 'msi', 'dmg', 'mac', 'linux', 'android', 'ios',
    'library', 'binary', 'disk', 'font', 'design', 'database', 'book', 'archive', 'media'].includes(kind) && ext !== 'sql') {
    return (
      <div className="h-full flex flex-col bg-term-bg">
        <Header kind="文件" badge={ext.toUpperCase()} />
        <p className="p-4 text-sm text-text-muted" role="status">
          此格式无法在这里预览。{remote ? '请从文件树选择「下载到…」。' : '请使用支持此格式的应用打开。'}
        </p>
      </div>
    )
  }

  // Markdown 渲染预览（支持只读渲染与只读源码编辑器切换）
  if (isMarkdownPath(filePath)) {
    return (
      <MarkdownPreviewPane
        key={filePath}
        filePath={filePath}
        copyPath={copyPath || filePath}
        line={line}
        embedded={embedded}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onOpenRelativePath={onOpenRelativePath}
        resolveImage={resolveImage}
        onClose={onClose}
      />
    )
  }

  // 其余文件按只读代码编辑器模式预览。
  return (
    <CodePreviewPane
      key={filePath}
      embedded={embedded}
      fullscreen={fullscreen}
      copyPath={copyPath || filePath}
      line={line}
      filePath={filePath}
      onToggleFullscreen={onToggleFullscreen}
      onClose={onClose}
    />
  )
}
