// Opt-in on Apple Silicon: node --experimental-strip-types --test tests/mac-update-install.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, copyFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { prepareMacUpdate } from '../src/main/macUpdateInstall.ts'

test('only commit a healthy update; restore the signed original on early exit or a false readiness signal', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64', timeout: 240_000,
}, async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'cr-update-test-'))
  const install = join(tmp, 'install')
  const from = join(install, 'Claude Remote.app')
  const to = join(tmp, 'image', 'Claude Remote.app')
  const executable = join(from, 'Contents/MacOS/Claude Remote')
  const dmgPath = join(tmp, 'release.dmg')
  const updateModule = new URL('../src/main/macUpdateInstall.ts', import.meta.url).href
  try {
    await mkdir(install)
    const main = join(tmp, 'Fixture.swift'), helper = join(tmp, 'update-helper'), fixture = join(tmp, 'fixture')
    // This app only records the launched bundle's version in the temporary install folder.
    await writeFile(main, `import Foundation
let bundle = Bundle.main
let path = bundle.bundleURL.deletingLastPathComponent().appendingPathComponent("launched")
if let version = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
    let env = ProcessInfo.processInfo.environment
    if let ack = env["CLAUDE_REMOTE_UPDATE_ACK"] {
        let mode = env["CR_FIXTURE_UPDATE_BEHAVIOR"]
        if mode == "crash" { exit(47) }
        let pid = mode == "false-ack" ? "0" : String(getpid())
        try pid.write(toFile: ack, atomically: true, encoding: .utf8)
        if mode == "false-ack" { sleep(130); exit(48) }
    }
    try version.write(to: path, atomically: true, encoding: .utf8)
    if env["CLAUDE_REMOTE_UPDATE_ACK"] != nil { sleep(2) }
}
`)
    const swiftc = (...args) => execFileSync('/usr/bin/xcrun', ['swiftc', '-module-cache-path', join(tmp, 'cache'), ...args])
    swiftc(fileURLToPath(new URL('../macos/UpdateHelper.swift', import.meta.url)), '-o', helper)
    swiftc(main, '-o', fixture)
    for (const [bundle, version] of [[from, '1.0.0'], [to, '1.1.0']]) {
      await mkdir(join(bundle, 'Contents/MacOS'), { recursive: true })
      await mkdir(join(bundle, 'Contents/Resources/macos'), { recursive: true })
      await copyFile(helper, join(bundle, 'Contents/Resources/macos/update-helper'))
      const exec = join(bundle, 'Contents/MacOS/Claude Remote')
      await copyFile(fixture, exec)
      await chmod(exec, 0o755)
      await writeFile(join(bundle, 'Contents/Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.ttmux.app</string>
<key>CFBundleExecutable</key><string>Claude Remote</string>
<key>CFBundleName</key><string>Claude Remote Fixture</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
<key>CFBundleVersion</key><string>${version}</string>
<key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`)
      execFileSync('/usr/bin/codesign', ['--deep', '--force', '--sign', '-', bundle], { stdio: 'pipe' })
    }
    execFileSync('/usr/bin/hdiutil', ['create', '-fs', 'HFS+', '-srcfolder', join(tmp, 'image'), dmgPath])
    await assert.rejects(prepareMacUpdate({ dmgPath, version: '1.2.0' }, executable), /版本不匹配/)
    assert.deepEqual(await readdir(install), ['Claude Remote.app'])
    const script = `import {prepareMacUpdate} from ${JSON.stringify(updateModule)};
const staged = await prepareMacUpdate({dmgPath:process.argv[1],version:'1.1.0'},process.argv[2]);
await staged.launch();
`
    for (const [behavior, expected] of [['crash', '1.0.0'], ['false-ack', '1.0.0'], ['healthy', '1.1.0']]) {
      await rm(join(install, 'launched'), { force: true })
      await promisify(execFile)(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, dmgPath, executable], {
        timeout: 60_000, env: { ...process.env, CR_FIXTURE_UPDATE_BEHAVIOR: behavior },
      })
      const deadline = Date.now() + 75_000
      while (Date.now() < deadline) {
        if ((await readFile(join(install, 'launched'), 'utf8').catch(() => '')) === expected &&
          !(await readdir(install)).some(name => name.startsWith('.claude-remote-update-'))) break
        await wait(100)
      }
      assert.equal(await readFile(join(install, 'launched'), 'utf8'), expected, behavior)
      const version = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(from, 'Contents/Info.plist')], {encoding:'utf8'}).trim()
      assert.equal(version, expected, behavior)
      assert.deepEqual((await readdir(install)).sort(), ['Claude Remote.app', 'launched'])
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})
