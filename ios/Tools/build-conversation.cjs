// Use the same mobile projector and Markdown pipeline as the Harmony client.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const harmony = path.resolve(__dirname, '../../harmonyos');
const deps = createRequire(path.join(harmony, 'tools/package.json'));
const esbuild = deps('esbuild');
const pages = path.join(harmony, 'entry/src/main/ets');
const attachments = fs.readFileSync(path.join(pages, 'services/Attachments.ets'), 'utf8');
esbuild.build({
  entryPoints:[path.join(__dirname, 'conversation-adapter.js')],
  plugins: [{ name: 'portable-attachments', setup(build) {
    build.onResolve({filter:/^file-kinds$/}, () => ({path:'kinds',namespace:'file-kinds'}));
    build.onLoad({filter:/.*/,namespace:'file-kinds'}, () => {
      const source = fs.readFileSync(path.join(pages,'services/FileType.ets'),'utf8');
      const end = source.indexOf('const icons:');
      if (end < 0) throw Error('Inspect the updated file classifier.');
      return {contents:source.slice(0,end),loader:'ts'};
    });
    build.onResolve({filter:/^queue-receipts$/}, () => ({path:'outbox',namespace:'outbox'}));
    build.onLoad({filter:/.*/,namespace:'outbox'}, () => {
      const src = fs.readFileSync(path.join(pages, 'services/Outbox.ets'),'utf8');
      const names = ['withGuideState','matchesReceipt','reconcileGuides','needsTranscriptRefresh'];
      return {contents:names.map(name => {
        const start = src.indexOf('export function '+name+'(');
        if (start < 0) throw Error('Missing outbox function '+name);
        return src.slice(start,src.indexOf('\n}',start)+2);
      }).join('\n'),loader:'ts'};
    });
    build.onResolve({filter:/^chat-format$/}, () => ({path:'format',namespace:'format'}));
    build.onLoad({filter:/.*/,namespace:'format'}, () => {
      const page = fs.readFileSync(path.join(pages,'pages/Index.ets'),'utf8');
      const names = ['pad2Num','formatTurnStatsText','summarizeWorkStep','getToolBadgeMeta','summarizeApprovalCard','formatCleanPromptDisplay','isLikelyCodeLine','computePatchStats','toolBadgeForName','stripToolPrefix','extractYesNoPair','isRecommendedChoice','formatLocalResetTime','formatLocalTzLabel'];
      const funcs = names.map(name => {
        const start = page.indexOf('function '+name+'(');
        const end = page.indexOf('\n}',start);
        if (start<0 || end<0) throw Error('Missing Harmony function '+name);
        return 'export '+page.slice(start,end+2);
      });
      const methods = ['updateQuotaMeters','addMeter'].map(name => {
        const start = page.indexOf('  private '+name+'(');
        const end = page.indexOf('\n  }',start);
        if(start<0 || end<0) throw Error('Missing quota method '+name);
        return page.slice(start,end+4).replace('  private '+name,'export function '+name);
      });
      const remote = fs.readFileSync(path.join(pages,'services/Remote.ets'),'utf8');
      for (const name of ['normalizeSteerText','validateSteerText']) {
        const start = remote.indexOf('export function '+name+'(');
        if (start < 0) throw Error('Missing Harmony steer helper '+name);
        funcs.push(remote.slice(start,remote.indexOf('\n}',start)+2));
      }
      const store = fs.readFileSync(path.join(pages,'services/LocalStore.ets'),'utf8');
      const start = store.indexOf('function serializeCompactMessage(');
      if(start<0) throw Error('Missing compact serialization');
      const notifier = fs.readFileSync(path.join(pages,'services/Notifier.ets'),'utf8');
      const preview = notifier.indexOf('function stripMarkdownPreview(');
      if (preview < 0) throw Error('Missing Harmony notification preview');
      funcs.push('export '+notifier.slice(preview,notifier.indexOf('\n}',preview)+2));
      funcs.push(...methods,'export '+store.slice(start,store.indexOf('\n}',start)+2));
      return {contents:"const ACCENT_BRAND='#C97552';\n"+funcs.join('\n'),loader:'ts'};
    });
    build.onResolve({filter:/^attachment-format$/}, () => ({path:'attachments',namespace:'portable'}));
    build.onLoad({filter:/.*/,namespace:'portable'}, () => {
      const start = attachments.indexOf('export function messageWithAttachments(');
      const end = attachments.indexOf('export async function cacheThumbnail(', start);
      if (start < 0 || end < 0) throw Error('Inspect the updated Harmony attachment formatter.');
      return {contents: attachments.slice(start,end),loader:'ts'};
    });
  }}],
  bundle:true, globalName:'Harmony', format:'iife', target:'es2021', platform:'neutral',
  legalComments:'none', minify:true, outfile:path.resolve(__dirname,'../App/ConversationEngine.txt')
}).catch(error => {console.error(error); process.exitCode=1;});

// Keep MathJax lazy: ordinary conversations never initialize its JSContext.
esbuild.build({
  entryPoints:[path.join(pages,'desktop/mathRenderer.js')],
  bundle:true, globalName:'HarmonyMath', format:'iife', target:'es2021', platform:'neutral',
  legalComments:'none', minify:true, outfile:path.resolve(__dirname,'../App/MathEngine.txt')
}).catch(error => { console.error(error); process.exitCode=1; });
