import React, { useState } from 'react'
import type { LocalCommandDivider } from '../utils/localCommand'

interface Props {
  divider: LocalCommandDivider
}

export default function ConversationCommandDivider({ divider }: Props) {
  const [open, setOpen] = useState(false)

  return (
    <div className="chat-cmd-divider-wrap" data-error={divider.isError || undefined}>
      <div className="chat-cmd-divider" role="status" title={divider.rawTitle || divider.label}>
        {divider.detail ? (
          <button
            type="button"
            className="chat-cmd-divider-btn"
            aria-expanded={open}
            onClick={() => setOpen(v => !v)}
          >
            <span>{divider.label}</span>
            <span className="chat-cmd-chevron" aria-hidden="true">
              {open ? '⌄' : '›'}
            </span>
          </button>
        ) : (
          <span className="chat-cmd-divider-label">{divider.label}</span>
        )}
      </div>
      {open && divider.detail && <pre className="chat-cmd-detail">{divider.detail}</pre>}
    </div>
  )
}
