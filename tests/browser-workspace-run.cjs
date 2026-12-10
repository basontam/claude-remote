const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {spawnSync} = require('node:child_process')

async function run() {
  const root = path.resolve(__dirname, '..')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ttmux-browser-workspace-'))
  try {
    const out = path.join(temp, 'ui'), home = path.join(temp, 'home'), data = path.join(temp, 'user-data')
    for (const dir of [out,home,data]) fs.mkdirSync(dir)
    process.chdir(root)
    const {build} = await import('vite')
    const promptTest = process.argv.includes('--terminal-prompt')
    await build({root, configFile:false, define:{'process.env.NODE_ENV':'"production"'}, base:'./', cacheDir:path.join(temp,'vite'), logLevel:'error', build:{outDir:out, emptyOutDir:false, minify:false, chunkSizeWarningLimit:12000,
      lib:{entry:path.join(__dirname, promptTest ? 'terminal-prompt-ui.tsx' : 'browser-workspace-ui.tsx'), name:'BrowserWorkspaceFixture', formats:['es'], fileName:()=> 'fixture.js', cssFileName:'fixture'}}})
    fs.writeFileSync(path.join(out,'index.html'), '<!doctype html><html lang="zh"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' \'wasm-unsafe-eval\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data:; font-src \'self\' data:; frame-src https://fixture.invalid ttmux-preview: about:"><link rel="stylesheet" href="fixture.css"><body><div id="root" style="height:100vh"></div><script type="module" src="fixture.js"></script>')
    const env = {HOME:home, CFFIXED_USER_HOME:home, TTMUX_FIXTURE:temp, PATH:process.env.PATH, LANG:'en_US.UTF-8', TMPDIR:os.tmpdir()}
    for (const key of ['DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','SystemRoot','SYSTEMROOT','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','WINDIR','SystemDrive','COMSPEC','ProgramData']) if (process.env[key]) env[key]=process.env[key]
    if(promptTest) env.TTMUX_PROMPT_FIXTURE='1'
    if(process.argv.includes('--capture')) env.TTMUX_CAPTURE_FIXTURE='1'
    const child = spawnSync(require('electron'), [path.join(__dirname,'browser-workspace-electron.cjs')], {cwd:root, env, stdio:'inherit', timeout:90000})
    if(child.error) throw child.error
    if(child.status!==0 || !fs.existsSync(path.join(temp,'passed'))) throw Error(`Electron fixture did not complete: ${child.signal || child.status}`)
  } finally { fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100}) }
}
run().catch(e=>{console.error(e);process.exitCode=1})
