import { newClaudeBinding } from '../../shared/remoteWorkspace'

export async function newRemoteSession(host: string, id: string, name: string) {
  const prepared = await window.ttmux.remote.prepareNewSession?.(host)
  if (!prepared?.directLaunch) {
    const remote = await window.ttmux.workbench.request({ op: 'newClaude', host, id, name })
    return { remote: newClaudeBinding(remote), freshLaunch: undefined }
  }
  const remote = newClaudeBinding({
    host, session: 'ttmux-claude--' + id, claudeSessionId: id, attachmentRoot: null,
    initialControls: prepared.initialControls,
  })
  return { remote, freshLaunch: { title: name } }
}
