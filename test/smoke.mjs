// Drives the built file in Chrome: node test/smoke.mjs [folder for screenshots]
// Run "node build.js" first. Uses the Chrome installed on this machine (CHROME_PATH overrides where it is).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const shots = process.argv[2];
const chrome = process.env.CHROME_PATH || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome'].find((p) => fs.existsSync(p));
if (!chrome) { console.log('OK - nothing to do (Chrome was not found; set CHROME_PATH)'); process.exit(0); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaml-studio-'));
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: path.join(tmp, 'profile'), args: ['--window-size=1280,800', '--allow-file-access-from-files'] });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
// The file pickers cannot be driven from here, so the page falls back to a file input and a download.
await page.evaluateOnNewDocument(() => { delete window.showOpenFilePicker; delete window.showSaveFilePicker; });
await page.goto(pathToFileURL(path.join(root, 'my-yaml-studio.html')).href);
await page.waitForSelector('.cm-content');

let n = 0;
const step = async (name, fn) => { await fn(); n++; console.log('ok - ' + name); };
const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, name + '.png') }); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (sel) => page.$eval(sel, (e) => e.textContent);
const doc = () => page.evaluate(() => yamlStudio.view.state.doc.toString());
const setDoc = (s) => page.evaluate((s) => { const v = yamlStudio.view; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: s } }); }, s);
const cmd = (name, ...a) => page.evaluate((name, a) => { yamlStudio.commands[name](...a); }, name, a);
const settled = () => wait(600);

await step('starts with one empty tab and no errors', async () => {
  assert.equal((await page.$$('.tab')).length, 1);
  assert.match(await text('#st-save'), /Not saved to a file/);
  assert.match(await text('#st-wrap'), /Wrap: off/);
  assert.equal(await page.$eval('html', (e) => getComputedStyle(e.querySelector('.cm-scroller')).fontFamily.includes('Ubuntu Mono')), true);
  assert.equal(await page.evaluate(() => document.fonts.check('15px "Ubuntu Mono"')), true);
});
await step('sample document: colours, outline, hints, counts', async () => {
  await cmd('sample'); await settled();
  assert.ok((await page.$$('.orow')).length > 8);
  assert.match(await text('#st-problems'), /1 hint/);
  assert.match(await text('#st-counts'), /29 lines, \d+ words, \d+ chars/);
  assert.match(await text('#st-docs'), /2 documents/);
  assert.match(await text('#st-save'), /Unsaved changes/);
  assert.ok(await page.$('.ys-num')); assert.ok(await page.$('.ys-bool')); assert.ok(await page.$('.cm-lineNumbers')); assert.ok(await page.$('.cm-foldGutter .cm-fold-ic'));
  await shot('1-sample-light');
});
await step('typing in the editor works and tab inserts spaces', async () => {
  await page.evaluate(() => { const v = yamlStudio.view; v.dispatch({ selection: { anchor: v.state.doc.length } }); v.focus(); });
  await page.keyboard.type('extra:');
  await page.keyboard.press('Enter');
  await page.keyboard.type('child: 1');
  assert.ok((await doc()).endsWith('extra:\n  child: 1'));
  await settled();
  assert.match(await text('#st-path'), /doc 2: extra\.child/);
});
await step('errors show in the problems panel and clicking goes to the line', async () => {
  const good = await doc();
  await setDoc('a: 1\nb: [1, 2\nc: 3\na: 4\n'); await settled();
  assert.match(await text('#st-problems'), /error/);
  assert.ok((await page.$$('#problems .row.error')).length >= 1);
  assert.ok(await page.$('.cm-lintRange-error'));
  await shot('2-errors');
  await page.click('#problems .row.error'); 
  assert.match(await text('#st-pos'), /Ln [234],/);
  await setDoc(good); await settled();
});
await step('find, find all with click to line, replace all', async () => {
  await page.evaluate(() => yamlStudio.view.dispatch({ selection: { anchor: 0 } }));
  await page.keyboard.down('Meta'); await page.keyboard.press('f'); await page.keyboard.up('Meta');
  if (!(await page.$('.find'))) { await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control'); }
  await page.waitForSelector('.find input');
  await page.type('.find input', 'replicas');
  await wait(200);
  assert.match(await text('.find .fcount'), /2 found/);
  assert.ok((await page.$$('.cm-searchMatch')).length >= 2);
  await page.keyboard.press('Enter'); await wait(200);
  assert.match(await text('.find .fcount'), /1 of 2/);
  await page.keyboard.down('Alt'); await page.keyboard.press('Enter'); await page.keyboard.up('Alt'); await wait(200);
  assert.equal((await page.$$('#results .row')).length, 2);
  assert.match(await text('#results .rhead'), /2 matches for "replicas"/);
  await shot('3-find-all');
  await page.click('#results .row:nth-of-type(3)');
  assert.match(await text('#st-pos'), /Ln 17, Col 13 \(8 selected\)/);
  await cmd('replace'); await wait(100);
  await page.type('.find .rrow input', 'copies');
  await page.evaluate(() => [...document.querySelectorAll('.find .fb')].find((b) => b.textContent === 'Replace all').click());
  const d = await doc();
  assert.equal(d.includes('replicas'), false); assert.equal(d.match(/copies/g).length, 2);
  await page.keyboard.press('Escape');
  assert.equal(await page.$('.find'), null);
});
await step('undo, folding, fold to level, word wrap', async () => {
  await cmd('undo');
  assert.equal((await doc()).match(/replicas/g).length, 2);
  await cmd('foldAll'); await wait(100);
  assert.ok((await page.$$('.cm-foldPlaceholder')).length >= 2);
  await shot('4-folded');
  await cmd('unfoldAll'); await wait(100);
  assert.equal((await page.$$('.cm-foldPlaceholder')).length, 0);
  await page.evaluate(() => document.querySelector('[data-menu="view"]').click());
  await page.evaluate(() => [...document.querySelectorAll('.menu .mi')].find((b) => b.textContent.startsWith('Fold to level 2')).click());
  await wait(100);
  assert.ok((await page.$$('.cm-foldPlaceholder')).length >= 2);
  await cmd('unfoldAll');
  await cmd('wrap');
  assert.match(await text('#st-wrap'), /Wrap: on/); assert.ok(await page.$('.cm-lineWrapping'));
  await cmd('wrap');
  assert.equal(await page.$('.cm-lineWrapping'), null);
});
await step('format, sort keys, convert to JSON and back', async () => {
  await setDoc('b:    1\na:\n      - x\n      - y\n'); await cmd('format');
  assert.equal(await doc(), 'b: 1\na:\n  - x\n  - y\n');
  await cmd('sortKeys');
  assert.equal(await doc(), 'a:\n  - x\n  - y\nb: 1\n');
  await cmd('toJSON');
  assert.deepEqual(JSON.parse(await doc()), { a: ['x', 'y'], b: 1 });
  assert.match(await text('.tab.on .tname'), /\.json$/);
  await cmd('toYAML');
  assert.equal(await doc(), 'a:\n  - x\n  - y\nb: 1\n');
  assert.equal((await page.$$('.tab')).length, 4);
});
await step('open a file, go to anchor, load a schema', async () => {
  const f = path.join(tmp, 'service.yml'), s = path.join(tmp, 'service.schema.json');
  fs.writeFileSync(f, 'base: &base\r\n    port: 8080\r\nweb:\r\n    cfg: *base\r\n    name: 5\r\n');
  fs.writeFileSync(s, JSON.stringify({ type: 'object', properties: { web: { type: 'object', properties: { name: { type: 'string' } } } } }));
  let [chooser] = await Promise.all([page.waitForFileChooser(), cmd('open')]);
  await chooser.accept([f]);
  await page.waitForFunction(() => document.querySelector('.tab.on .tname').textContent === 'service.yml');
  await settled();
  assert.match(await text('#st-eol'), /CRLF/); assert.match(await text('#st-indent'), /Spaces: 4/);
  await page.evaluate(() => { const v = yamlStudio.view; v.dispatch({ selection: { anchor: v.state.doc.toString().indexOf('*base') + 2 } }); });
  await cmd('gotoAnchor');
  assert.match(await text('#st-pos'), /Ln 1, Col 12 \(5 selected\)/);
  [chooser] = await Promise.all([page.waitForFileChooser(), cmd('loadSchema')]);
  await chooser.accept([s]);
  await page.waitForFunction(() => /Schema: service/.test(document.querySelector('#st-schema').textContent));
  await settled();
  assert.match(await text('#problems'), /web\.name: must be string/);
  assert.ok(await page.$('.cm-lintRange-error'));
  await page.evaluate(() => yamlStudio.commands.clearSchema());
  assert.equal(await page.$('.cm-lintRange-error'), null);
  await page.evaluate(() => yamlStudio.view.dispatch({ changes: { from: 0, insert: ' ' } }));
  await page.evaluate(() => yamlStudio.commands.undo());
  [chooser] = await Promise.all([page.waitForFileChooser(), cmd('loadSchema')]);
  await chooser.accept([s]);
  await page.waitForSelector('.cm-lintRange-error');
  await shot('5-schema-error');
});
await step('ruler and vertical guides: none at first, drag out of column 0, move, send back', async () => {
  const lefts = () => page.evaluate(() => { const v = yamlStudio.view, line = v.contentDOM.querySelector('.cm-line'); const x0 = line.getBoundingClientRect().left + parseFloat(getComputedStyle(line).paddingLeft);
    return [...document.querySelectorAll('.ys-guide')].map((e) => Math.round((e.getBoundingClientRect().left - x0) / v.defaultCharacterWidth * 100) / 100).sort((a, b) => a - b); });
  const handles = () => page.evaluate(() => { const v = yamlStudio.view, line = v.contentDOM.querySelector('.cm-line'); const x0 = line.getBoundingClientRect().left + parseFloat(getComputedStyle(line).paddingLeft);
    return [...document.querySelectorAll('.rguide')].map((e) => { const r = e.getBoundingClientRect(); return Math.round((r.left + r.width / 2 - 0.5 - x0) / v.defaultCharacterWidth * 100) / 100; }); });
  const xOf = (col) => page.evaluate((col) => { const v = yamlStudio.view, line = v.contentDOM.querySelector('.cm-line'); return line.getBoundingClientRect().left + parseFloat(getComputedStyle(line).paddingLeft) + col * v.defaultCharacterWidth; }, col);
  const y = await page.$eval('.ruler', (e) => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; });
  const drag = async (from, to, dy = 0) => { await page.mouse.move(await xOf(from), y); await page.mouse.down(); await page.mouse.move(await xOf((from + to) / 2), y + dy / 2, { steps: 3 }); await page.mouse.move(await xOf(to), y + dy, { steps: 3 }); await page.mouse.up(); await wait(150); };
  await wait(150);
  assert.ok(await page.$('.ruler')); assert.ok(await page.$('.rdock'));
  assert.deepEqual(await lefts(), []);                               // no guides to start with
  assert.match(await text('.rnum'), /^10$/);
  await page.mouse.click(await xOf(40), y); await wait(150);         // a click on the ruler adds nothing
  assert.deepEqual(await lefts(), []);
  await drag(0, 4);                                                  // out of the handle at column 0
  assert.deepEqual(await lefts(), [4]); assert.deepEqual(await handles(), [4]);
  await drag(0, 30); await drag(0, 8);
  assert.deepEqual(await lefts(), [4, 8, 30]);
  await drag(30, 80);                                                // move
  assert.deepEqual(await lefts(), [4, 8, 80]);
  await drag(8, 0);                                                  // back to column 0
  assert.deepEqual(await lefts(), [4, 80]);
  await drag(80, 80, 120);                                           // off the ruler
  assert.deepEqual(await lefts(), [4]);
  await page.mouse.click(await xOf(4), y); await page.mouse.click(await xOf(4), y); await wait(150);
  assert.deepEqual(await lefts(), []);                               // double-click
  await page.evaluate(() => { const v = yamlStudio.view; v.dispatch({ selection: { anchor: 9 } }); });
  await cmd('addGuide'); await wait(150);
  assert.deepEqual(await lefts(), [9]);
  await cmd('indentGuides'); await wait(150);
  assert.deepEqual(await lefts(), [4, 8, 12, 16, 20, 24]);            // service.yml indents with 4 spaces
  assert.ok(await page.$('.rdock.full'));
  await drag(0, 50);                                                 // a seventh is refused
  assert.deepEqual(await lefts(), [4, 8, 12, 16, 20, 24]);
  await cmd('guides'); await wait(150);
  assert.equal((await lefts()).length, 0);
  await cmd('guides'); await wait(150);
  assert.equal((await lefts()).length, 6);
  await cmd('ruler'); await wait(150);
  assert.equal(await page.$('.ruler'), null); assert.equal((await lefts()).length, 6);
  await cmd('ruler'); await cmd('clearGuides'); await drag(0, 6); await drag(0, 40);
  assert.deepEqual(await lefts(), [6, 40]);
  // Menus open above the ruler and the find bar.
  await cmd('find'); await page.evaluate(() => document.querySelector('[data-menu="view"]').click());
  assert.equal(await page.evaluate(() => { const r = document.querySelector('.ruler').getBoundingClientRect(); const el = document.elementFromPoint(r.left + 120, r.top + 8); return !!el.closest('.menu'); }), true);
  await shot('7-ruler-guides');
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
});
await step('dark theme, and the session survives a reload', async () => {
  await cmd('theme', 'dark');
  assert.equal(await page.$eval('html', (e) => e.dataset.appTheme), 'dark');
  await shot('6-dark');
  const before = await doc();
  await wait(900);
  await page.reload(); await page.waitForSelector('.cm-content'); await settled();
  assert.equal((await page.$$('.tab')).length, 5);
  assert.equal(await doc(), before);
  assert.equal(await page.$eval('html', (e) => e.dataset.appTheme), 'dark');
  assert.match(await text('#st-schema'), /Schema: service/);
  assert.match(await text('#problems'), /web\.name: must be string/);
});
await step('save without file access downloads the text with its line endings', async () => {
  const dl = path.join(tmp, 'dl'); fs.mkdirSync(dl);
  const cdp = await page.createCDPSession();
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl });
  cmd('save');
  await page.waitForSelector('.modal input');
  await page.keyboard.press('Enter');
  for (let i = 0; i < 40 && !fs.existsSync(path.join(dl, 'service.yml')); i++) await wait(100);
  assert.match(fs.readFileSync(path.join(dl, 'service.yml'), 'utf8'), /^base: &base\r\n {4}port: 8080\r\n/);
  await wait(200);
  assert.match(await text('#st-save'), /Saved \d/);
});
await step('closing a changed tab asks first', async () => {
  await page.evaluate(() => yamlStudio.view.dispatch({ changes: { from: 0, insert: '# x\n' } }));
  await page.click('.tab.on .tclose');
  await page.waitForSelector('.modal');
  assert.match(await text('.modal h2'), /Save changes/);
  await page.evaluate(() => [...document.querySelectorAll('.modal .btn')].find((b) => b.textContent === "Don't save").click());
  await wait(100);
  assert.equal((await page.$$('.tab')).length, 4);
});
await browser.close();
fs.rmSync(tmp, { recursive: true, force: true });
assert.deepEqual(errors, []);
console.log(n + ' steps passed');
