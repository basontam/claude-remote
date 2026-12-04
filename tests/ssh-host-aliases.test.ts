import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sshHostAliases } from '../src/main/sshHostAliases'

it('enumerates concrete aliases and included configs without connecting to any host', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ttmux-ssh-hosts-'))
  try {
    expect(await sshHostAliases(home)).toEqual([])
    const ssh = join(home, '.ssh')
    await mkdir(join(ssh, 'team hosts'), { recursive: true })
    await writeFile(join(ssh, 'config'), 'Host mac win # comment\n  HostName private.example\nInclude "team hosts/*.conf"\nHost * !legacy foo?\n')
    await writeFile(join(ssh, 'team hosts/work.conf'), 'Host=WORK Mac\nInclude ~/.ssh/config\n')
    expect(await sshHostAliases(home)).toEqual(['mac', 'win', 'WORK'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
