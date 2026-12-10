// Refresh the JavaScriptCore resource when the desktop terminal parser changes.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname, '../..');
const source = fs.readFileSync(path.join(root, 'src/renderer/utils/terminalPrompt.ts'), 'utf8');
const tree = ts.createSourceFile('prompt.ts', source, ts.ScriptTarget.Latest, true);
const portable = tree.statements.filter(node => !ts.isImportDeclaration(node) &&
    !['readTerminalPrompt', 'dispatchPromptKeystrokes'].includes(node.name?.text))
    .map(node => node.getText(tree).replace(/^export /, '')).join('\n');
fs.writeFileSync(path.join(root, 'ios/App/PromptParser.txt'),
    '// Generated from src/renderer/utils/terminalPrompt.ts by Tools/build-prompt.cjs\n' +
    ts.transpileModule(portable, {compilerOptions: {target: ts.ScriptTarget.ES2021}}).outputText);
