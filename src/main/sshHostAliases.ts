import { glob, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// Enumerate concrete OpenSSH aliases locally, including files named by Include.
export async function sshHostAliases(home = homedir()): Promise<string[]> {
  const directory = join(home, '.ssh')
  const hosts = new Map<string, string>()
  const visited = new Set<string>()
  async function readConfig(path: string, depth: number) {
    if (depth > 16) return
    const file = await realpath(path)
    if (visited.has(file) || !(await stat(file)).isFile()) return
    visited.add(file)
    const contents = await readFile(file, 'utf8')
    for (const line of contents.split(/\r?\n/)) {
      const match = /^\s*(Host|Include)(?:\s*=\s*|\s+)(.*)$/i.exec(line)
      if (!match) continue
      const tokens = match[2].match(/(?:[^\s#"'\\]|\\.|"[^"]*"|'[^']*')+|#.*/g) || []
      for (const token of tokens) {
        if (token.startsWith('#')) break
        const value = token.replace(/"([^"]*)"|'([^']*)'|\\(.)/g, (_, a, b, c) => a ?? b ?? c)
        if (match[1].toLowerCase() === 'host') {
          if (/^[a-z\d_][a-z\d_.@-]{0,254}$/i.test(value) && !hosts.has(value.toLowerCase())) hosts.set(value.toLowerCase(), value)
        } else {
          const pattern = value.startsWith('~/') || value.startsWith('~\\')
            ? join(home, value.slice(2))
            : resolve(directory, value)
          for await (const included of glob(pattern)) await readConfig(included, depth + 1)
        }
      }
    }
  }
  try { await readConfig(join(directory, 'config'), 0) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return [...hosts.values()].sort((a, b) => a.localeCompare(b))
}
