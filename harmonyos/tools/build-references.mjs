import { build } from 'esbuild'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
await build({entryPoints:['tools/mobile/references.ts'], bundle:true, platform:'neutral',format:'esm',target:'es2021',
  alias:Object.fromEntries(['unified','remark-parse','remark-gfm','remark-math'].map(name=>[name,require.resolve(name)])),
  outfile:'entry/src/main/ets/desktop/references.js', legalComments:'none'})

await build({entryPoints:['tools/mobile/mathRenderer.ts'], bundle:true, minify:true, platform:'neutral',format:'esm',target:'es2021',
  define:{PACKAGE_VERSION:'"3.2.2"'},
  outfile:'entry/src/main/ets/desktop/mathRenderer.js', legalComments:'none'})

await build({entryPoints:['../src/renderer/utils/localCommand.ts'], bundle:true, platform:'neutral',format:'esm',target:'es2021',
  outfile:'entry/src/main/ets/desktop/localCommand.js', legalComments:'none'})

await build({entryPoints:['tools/mobile/agentActivity.ts'], bundle:true, platform:'neutral',format:'esm',target:'es2021',
  outfile:'entry/src/main/ets/desktop/agentActivity.js', legalComments:'none'})

await build({stdin:{contents:"export { classifyProtocolError, parseEnsureReport, reclaimCommand, resolveCommand, recommendConflictResolution } from '../src/main/sessionProtocol.ts'",resolveDir:process.cwd()},
  bundle:true, platform:'neutral',format:'esm',target:'es2022',outfile:'entry/src/main/ets/desktop/sessionProtocol.js',legalComments:'none'})
