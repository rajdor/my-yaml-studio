// Builds my-yaml-studio.html: one self-contained file with the editor, the parser, the font and the icons inside it.
//   node build.js
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const root = __dirname;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const pkg = require('./package.json');
const ver = (p) => require(path.join(root, 'node_modules', p, 'package.json')).version;

const icons = {};
for (const f of fs.readdirSync(path.join(root, 'assets/icons')).sort()) {
  if (!f.endsWith('.svg')) continue;
  icons[f.slice(0, -4)] = read('assets/icons/' + f).replace('<rect width="256" height="256" fill="none"/>', '').replace('<svg ', '<svg aria-hidden="true" ').trim();
}

const libs = { CodeMirror: ver('@codemirror/view'), yaml: ver('yaml'), Ajv: ver('ajv') };
const js = esbuild.buildSync({
  entryPoints: [path.join(root, 'src/main.mjs')], bundle: true, minify: true, format: 'iife', write: false, charset: 'ascii', legalComments: 'none',
  target: ['chrome110', 'safari16', 'firefox115'],
  define: { __VERSION__: JSON.stringify(pkg.version), __LIBS__: JSON.stringify(libs) }
}).outputFiles[0].text;

const font = (f) => fs.readFileSync(path.join(root, 'assets/fonts', f)).toString('base64');
const safe = (s) => s.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
const parts = {
  VERSION: pkg.version,
  CSS: read('src/app.css'),
  FONT_REGULAR: font('UbuntuMono-Regular.ttf'),
  FONT_BOLD: font('UbuntuMono-Bold.ttf'),
  ICONS: safe(JSON.stringify(icons)),
  JS: safe(js)
};
// A function as the replacement, so "$" in the bundle is not read as a replacement pattern.
const html = read('src/index.template.html').replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (k in parts ? parts[k] : m));
const out = path.join(root, 'my-yaml-studio.html');
fs.writeFileSync(out, html);
console.log('Built', out, (fs.statSync(out).size / 1024).toFixed(0) + ' KB');
