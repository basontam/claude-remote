// Use the same turn partitioning and terminal question parser as the Mac renderer.
const fs = require('node:fs');
const path = require('node:path');
const sdk = process.env.DEVECO_SDK_HOME || '/Applications/DevEco-Studio.app/Contents/sdk';
const ts = require(path.join(sdk,'default/openharmony/ets/build-tools/ets-loader/node_modules/typescript'));
const dest = 'entry/src/main/ets/desktop';
const modules = [['conversationWork','../src/renderer/utils/conversationWork.ts'],['terminalPrompt','../src/renderer/utils/terminalPrompt.ts']];
for (const [name,input] of modules) {
  let source = fs.readFileSync(input,'utf8');
  if (name==='terminalPrompt') {
    const start=source.indexOf('export function readTerminalPrompt('), end=source.indexOf('function navigationSteps(',start);
    if (start<0 || end<0) throw Error('Desktop prompt adapter changed');
    source=(source.slice(0,start)+source.slice(end)).replace(/^import .* from .*$/gm,'');
  }
  const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2021,module:ts.ModuleKind.ESNext}}).outputText;
  fs.writeFileSync(dest+'/'+name+'.js',js);
}
