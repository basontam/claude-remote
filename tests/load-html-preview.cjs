const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

module.exports = function loadHtmlPreview(temp) {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/htmlPreview.ts'), 'utf8')
  const target = path.join(temp, 'html-preview-main.cjs')
  const {outputText} = ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022}})
  fs.writeFileSync(target, outputText, {flag:'wx'})
  return require(target)
}
