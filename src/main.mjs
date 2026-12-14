// YAML Studio: the interface. build.js bundles this with CodeMirror 6, the yaml parser and Ajv into my-yaml-studio.html.
import { EditorState, Compartment, EditorSelection, RangeSetBuilder, Text } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightWhitespace, ViewPlugin, Decoration, layer, RectangleMarker, showPanel } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, undo, redo, undoDepth, redoDepth, indentMore, indentLess, toggleComment, selectAll } from '@codemirror/commands';
import { search, SearchQuery, setSearchQuery, getSearchQuery, findNext, findPrevious, replaceNext, replaceAll, openSearchPanel, closeSearchPanel, searchPanelOpen, highlightSelectionMatches, selectNextOccurrence } from '@codemirror/search';
import { syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching, foldGutter, foldKeymap, indentUnit, syntaxTree, ensureSyntaxTree, foldAll, unfoldAll, foldable, foldEffect, unfoldEffect, foldedRanges } from '@codemirror/language';
import { linter, lintGutter, setDiagnostics, nextDiagnostic } from '@codemirror/lint';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { yaml } from '@codemirror/lang-yaml';
import { tags as t } from '@lezer/highlight';
import { analyse, compileSchema, parse, pathAt, formatPath, outline, outlineId, format, toJSON, toBlockYAML, detectIndent } from './yaml-tools.mjs';

const APP = 'YAML Studio';
const ICONS = window.YS_ICONS || {};
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const SESSION = 'yaml-studio.session', SETTINGS = 'yaml-studio.settings';
const $ = (s) => document.querySelector(s);

/* ---------- small helpers ---------- */
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c);
  return e;
}
const icon = (name) => { const s = document.createElement('span'); s.className = 'ic'; s.innerHTML = ICONS[name] || ''; return s; };
const debounce = (fn, ms) => { let id; return (...a) => { clearTimeout(id); id = setTimeout(() => fn(...a), ms); }; };
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
};
/* File handles cannot go in localStorage; IndexedDB keeps them so a reopened tab can still save to its file. */
const idb = {
  db: null,
  open() { return this.db || (this.db = new Promise((res, rej) => { const r = indexedDB.open('yaml-studio', 1); r.onupgradeneeded = () => r.result.createObjectStore('handles'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); })); },
  async run(mode, fn) { try { const db = await this.open(); return await new Promise((res, rej) => { const tx = db.transaction('handles', mode); const rq = fn(tx.objectStore('handles')); tx.oncomplete = () => res(rq && rq.result); tx.onerror = () => rej(tx.error); }); } catch (e) { return null; } },
  set(k, v) { return this.run('readwrite', (s) => s.put(v, k)); },
  get(k) { return this.run('readonly', (s) => s.get(k)); },
  del(k) { return this.run('readwrite', (s) => s.delete(k)); }
};
let toastTimer;
function toast(msg, kind) {
  const el = $('#toast');
  el.textContent = msg; el.className = 'show' + (kind ? ' ' + kind : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.className = ''; }, kind === 'err' ? 5000 : 2600);
}
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');

/* ---------- state ---------- */
const S = {
  tabs: [], active: null, seq: 1, sessionOk: true, results: null,
  set: Object.assign({ theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light', wrap: false, whitespace: false, fontSize: 15, hints: true, version: '1.2', side: true, bottom: true, bottomTab: 'problems', sideW: 260, bottomH: 180, ruler: true, showGuides: true, guides: [] }, store.get(SETTINGS) || {})
};
let view = null;
let findUI = null;
let wantReplace = false;
const stateOf = (tab) => (tab === S.active && view ? view.state : tab.state);
const isDirty = (tab) => !stateOf(tab).doc.eq(tab.saved);
const saveSettings = () => store.set(SETTINGS, S.set);

/* ---------- dialogs ---------- */
function dialog({ title, body, buttons, input, wide }) {
  buttons = buttons || [{ label: 'OK', value: true, primary: true }];
  return new Promise((resolve) => {
    const field = input != null ? h('input', { type: 'text', spellcheck: 'false' }) : null;
    if (field) field.value = input;
    const close = (v) => { back.remove(); document.removeEventListener('keydown', onKey, true); resolve(field && v === true ? field.value : v); if (view) view.focus(); };
    const primary = buttons.find((b) => b.primary) || buttons[buttons.length - 1];
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); }
      else if (e.key === 'Enter' && (field || e.target.tagName !== 'BUTTON')) { e.preventDefault(); e.stopPropagation(); close(primary.value); }
    };
    const back = h('div', { class: 'modal-back', onmousedown: (e) => { if (e.target === back) close(null); } },
      h('div', { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', {}, title),
        h('div', { class: 'mbody' }, typeof body === 'string' ? h('p', {}, body) : body, field),
        h('div', { class: 'mbtns' }, buttons.map((b) => h('button', { class: 'btn' + (b.primary ? ' primary' : ''), onclick: () => close(b.value) }, b.label)))));
    document.addEventListener('keydown', onKey, true);
    document.body.append(back);
    if (field) { field.focus(); field.select(); } else back.querySelector('.btn.primary, .btn:last-child').focus();
  });
}
const modalOpen = () => !!document.querySelector('.modal-back');

/* ---------- editor set-up ---------- */
const cWrap = new Compartment(), cSpace = new Compartment(), cIndent = new Compartment(), cDark = new Compartment(), cRuler = new Compartment();
const confWrap = () => (S.set.wrap ? EditorView.lineWrapping : []);
const confSpace = () => (S.set.whitespace ? highlightWhitespace() : []);
const confIndent = (tab) => [indentUnit.of(' '.repeat(tab.indent)), EditorState.tabSize.of(tab.indent)];
const confDark = () => EditorView.darkTheme.of(S.set.theme === 'dark');
const confRuler = () => (S.set.ruler ? showPanel.of(createRuler) : []);

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--ed-size)', color: 'var(--text)', backgroundColor: 'var(--bg)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.35' },
  '.cm-content': { caretColor: 'var(--text)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text)' },
  '.cm-gutters': { backgroundColor: 'var(--panel)', color: 'var(--muted)', borderRight: '1px solid var(--line)' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 6px 0 10px', minWidth: '34px' },
  '.cm-activeLine': { backgroundColor: 'var(--active-line)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--hover)', color: 'var(--text)' },
  '.cm-selectionBackground': { backgroundColor: 'var(--sel-dim)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { backgroundColor: 'var(--sel)' },
  '.cm-panels': { backgroundColor: 'var(--panel)', color: 'var(--text)' },
  '.cm-panels-top': { borderBottom: '1px solid var(--line)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--accent-soft)', border: 'none', color: 'var(--accent)', padding: '0 6px', margin: '0 4px' },
  '.cm-tooltip': { backgroundColor: 'var(--panel)', color: 'var(--text)', border: '1px solid var(--line)', borderRadius: '5px', fontFamily: 'var(--ui-font)', fontSize: '13px' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--accent)', color: 'var(--bg)' },
  '.cm-searchMatch': { backgroundColor: 'var(--match)' },
  '.cm-searchMatch-selected': { backgroundColor: 'var(--match-on)' },
  '.cm-selectionMatch': { backgroundColor: 'var(--selmatch)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--selmatch)', outline: '1px solid var(--muted)' },
  '.cm-highlightSpace': { backgroundImage: 'radial-gradient(circle at 50% 55%, var(--muted) 12%, transparent 14%)', opacity: '0.7' },
  '.ys-guide': { backgroundColor: 'var(--guide)' },
  '.ys-num': { color: 'var(--tok-num)' },
  '.ys-bool, .ys-null': { color: 'var(--tok-bool)' }
});
const colours = HighlightStyle.define([
  { tag: t.definition(t.propertyName), color: 'var(--tok-key)' },
  { tag: t.string, color: 'var(--tok-string)' },
  { tag: t.special(t.string), color: 'var(--tok-meta)' },
  { tag: t.lineComment, color: 'var(--tok-comment)' },
  { tag: t.labelName, color: 'var(--tok-anchor)' },
  { tag: t.typeName, color: 'var(--tok-tag)' },
  { tag: [t.keyword, t.attributeValue], color: 'var(--tok-tag)' },
  { tag: t.meta, color: 'var(--tok-meta)', fontWeight: 'bold' },
  { tag: [t.separator, t.punctuation, t.squareBracket, t.brace], color: 'var(--tok-punct)' }
]);

/* The grammar calls every plain scalar "content"; this colours the ones a parser reads as a number, boolean or null. */
const PLAIN = [
  ['ys-num', /^[-+]?(\.\d+|\d+(\.\d*)?)([eE][-+]?\d+)?$|^0x[\da-fA-F]+$|^0o[0-7]+$|^[-+]?\.(inf|Inf|INF)$|^\.(nan|NaN|NAN)$/],
  ['ys-bool', /^(true|True|TRUE|false|False|FALSE)$/],
  ['ys-null', /^(null|Null|NULL|~)$/]
].map(([cls, re]) => [Decoration.mark({ class: cls }), re]);
const scalarColours = ViewPlugin.fromClass(class {
  constructor(v) { this.decorations = this.build(v); }
  update(u) { if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = this.build(u.view); }
  build(v) {
    const b = new RangeSetBuilder(); let last = -1;
    for (const { from, to } of v.visibleRanges) syntaxTree(v.state).iterate({ from, to, enter: (n) => {
      if (n.name !== 'Literal' || n.from < last || n.to - n.from > 40) return;
      const p = n.node.parent;
      if (p && p.name === 'Key') return;
      const s = v.state.sliceDoc(n.from, n.to);
      const hit = PLAIN.find((x) => x[1].test(s));
      if (hit) { b.add(n.from, n.to, hit[0]); last = n.to; }
    } });
    return b.finish();
  }
}, { decorations: (v) => v.decorations });

/* ---------- ruler and vertical guides ----------
   A guide sits at a column: the left edge of the character after that many characters. There are none to start with.
   New guides are dragged out of the handle at column 0 of the ruler; a guide dragged back to column 0, or off the ruler, goes back there. */
const MAX_GUIDES = 6, MAX_COL = 400;
const guideCols = () => S.set.guides || [];
function geometry(v) {
  const line = v.contentDOM.querySelector('.cm-line');
  return { cw: v.defaultCharacterWidth, textLeft: v.contentDOM.getBoundingClientRect().left + (line ? parseFloat(getComputedStyle(line).paddingLeft) || 0 : 0) };
}
const guideLayer = layer({ above: false, class: 'ys-guides', update: () => true, markers(v) {
  if (!S.set.showGuides || !guideCols().length) return [];
  const g = geometry(v), sc = v.scrollDOM.getBoundingClientRect();
  const top = v.contentDOM.getBoundingClientRect().top - (sc.top - v.scrollDOM.scrollTop);
  return guideCols().map((c) => new RectangleMarker('ys-guide', g.textLeft + c * g.cw - (sc.left - v.scrollDOM.scrollLeft), top, 1, Math.max(v.contentHeight, v.scrollDOM.clientHeight)));
} });
let rulerUI = null;
function redrawGuides() { if (!view) return; view.dispatch({}); if (rulerUI) rulerUI.sync(); updateTools(); }
function createRuler(v) {
  const track = h('div', { class: 'rtrack' }), cover = h('div', { class: 'rcover' }), nums = h('div', {}), marks = h('div', {});
  track.append(nums, marks);
  const dom = h('div', { class: 'ruler' }, track, cover);
  let cwDrawn = 0, lastDown = { col: -1, at: 0 }, dragging = -1;
  const sync = () => v.requestMeasure({ key: dom,
    read: () => ({ ...geometry(v), left: dom.getBoundingClientRect().left, gutter: (v.scrollDOM.querySelector('.cm-gutters') || {}).offsetWidth || 0 }),
    write: (g) => {
      track.style.left = g.textLeft - g.left + 'px';
      track.style.setProperty('--cw', g.cw + 'px');
      cover.style.width = g.gutter + 'px';
      if (cwDrawn !== g.cw) { cwDrawn = g.cw; nums.replaceChildren(...Array.from({ length: MAX_COL / 10 }, (_, i) => h('span', { class: 'rnum', style: 'left:' + (i + 1) * 10 * g.cw + 'px' }, String((i + 1) * 10)))); }
      const cols = S.set.showGuides ? guideCols() : [], full = guideCols().length >= MAX_GUIDES;
      marks.replaceChildren(
        h('div', { class: 'rdock' + (full ? ' full' : ''), style: 'left:0', title: full ? 'All ' + MAX_GUIDES + ' guides are in use; drag one back here to free it' : 'Drag out to add a vertical guide (' + guideCols().length + ' of ' + MAX_GUIDES + ' in use)' }),
        ...cols.map((c, i) => h('div', { class: 'rguide' + (c === dragging ? ' drag' : ''), 'data-i': i, style: 'left:' + c * g.cw + 'px', title: 'Guide at column ' + c + ': drag to move; drag back to column 0 or off the ruler, or double-click, to remove' })));
    } });
  dom.addEventListener('pointerdown', (e) => {
    const hit = e.target.closest('.rguide'), dock = e.target.closest('.rdock');
    if (e.button || (!hit && !dock)) return;
    e.preventDefault();
    const g = geometry(v), box = dom.getBoundingClientRect();
    const colAt = (x) => Math.max(0, Math.min(MAX_COL, Math.round((x - g.textLeft) / g.cw)));
    const rest = guideCols().slice();   // the guides that are not being dragged
    let col = 0, moved = false;
    if (hit) {
      col = rest.splice(+hit.dataset.i, 1)[0];
      // A second press on the same guide within a moment is a double-click: remove it. (The pointer is captured, so no dblclick event names the guide.)
      const now = Date.now(), twice = lastDown.col === col && now - lastDown.at < 450;
      lastDown = { col, at: now };
      if (twice) { lastDown.col = -1; G.remove(col); return; }
    } else if (rest.length >= MAX_GUIDES) { toast('Six guides is the most; drag one back to column 0 first'); return; }
    const start = col;
    const show = (c) => { dragging = c; S.set.guides = [...new Set(c > 0 ? [...rest, c] : rest)].sort((a, b) => a - b); S.set.showGuides = true; redrawGuides(); };
    dom.setPointerCapture(e.pointerId); dom.classList.add('dragging');
    const move = (ev) => {
      // Column 0, or well above or below the ruler, means "put it back".
      const c = Math.abs(ev.clientY - (box.top + box.height / 2)) > 40 ? 0 : colAt(ev.clientX);
      if (c === col) return;
      col = c; moved = true; show(c);
    };
    const up = () => {
      dom.removeEventListener('pointermove', move); dom.removeEventListener('pointerup', up); dom.removeEventListener('pointercancel', up);
      dom.classList.remove('dragging'); dragging = -1;
      if (moved) { show(col); dragging = -1; saveSettings(); redrawGuides(); if (col !== start && col > 0) lastDown.col = -1; }
    };
    dom.addEventListener('pointermove', move); dom.addEventListener('pointerup', up); dom.addEventListener('pointercancel', up);
  });
  v.scrollDOM.addEventListener('scroll', sync);
  const ui = { dom, top: true, sync, mount() { rulerUI = ui; sync(); }, update(u) { if (u.geometryChanged || u.viewportChanged) sync(); }, destroy() { v.scrollDOM.removeEventListener('scroll', sync); if (rulerUI === ui) rulerUI = null; } };
  return ui;
}
const G = {
  set(cols) { S.set.guides = [...new Set(cols)].filter((c) => c >= 1 && c <= MAX_COL).sort((a, b) => a - b).slice(0, MAX_GUIDES); S.set.showGuides = true; saveSettings(); redrawGuides(); },
  add(col) {
    const cols = guideCols().slice();
    if (cols.includes(col)) { toast('There is already a guide at column ' + col); return; }
    if (cols.length >= MAX_GUIDES) { toast('Six guides is the most; remove one first'); return; }
    G.set([...cols, col]); toast('Guide added at column ' + col);
  },
  remove(col) { G.set(guideCols().filter((c) => c !== col)); }
};

/* Tab moves to the next indent stop with spaces (YAML forbids tab indentation); with a selection it indents the lines. */
function tabKey(v) {
  if (v.state.selection.ranges.some((r) => !r.empty)) return indentMore(v);
  const unit = S.active.indent;
  v.dispatch(v.state.changeByRange((r) => {
    const n = unit - ((r.head - v.state.doc.lineAt(r.head).from) % unit);
    return { changes: { from: r.head, insert: ' '.repeat(n) }, range: EditorSelection.cursor(r.head + n) };
  }), { userEvent: 'input', scrollIntoView: true });
  return true;
}
/* Enter after "key:" or a block scalar header (| or >) starts the next line one level in; anything else is left to the default. */
function enterKey(v) {
  const s = v.state, r = s.selection.main;
  if (s.selection.ranges.length > 1 || !r.empty) return false;
  const line = s.doc.lineAt(r.head);
  if (line.text.slice(r.head - line.from).trim()) return false;
  const m = /^( *)((?:- +)*)(.*)$/.exec(line.text.slice(0, r.head - line.from));
  if (!m || !/(:|:\s+[|>][+-]?\d?[+-]?)$/.test(m[3].replace(/\s+#.*$/, '').trimEnd())) return false;
  const insert = '\n' + ' '.repeat(m[1].length + m[2].length + S.active.indent);
  v.dispatch({ changes: { from: r.head, to: line.to, insert }, selection: { anchor: r.head + insert.length }, userEvent: 'input', scrollIntoView: true });
  return true;
}
function aliasComplete(ctx) {
  const m = ctx.matchBefore(/\*[\w.-]*/);
  if (!m) return null;
  const names = new Set();
  for (const x of ctx.state.doc.toString().matchAll(/(?:^|[\s[,{:-])&([^\s,[\]{}]+)/g)) names.add(x[1]);
  return { from: m.from + 1, options: [...names].map((n) => ({ label: n, type: 'variable', detail: 'anchor' })), validFor: /^[\w.-]*$/ };
}

function runAnalysis() {
  const tab = S.active, doc = view.state.doc;
  const res = analyse(doc.toString(), { version: S.set.version, hints: S.set.hints, schema: tab.schema && tab.schema.validate });
  tab.analysis = { doc, docs: res.docs, diagnostics: res.diagnostics, anchors: res.anchors };
  tab.rows = null;
  renderProblems(); renderOutline(); updateStatus();
  return res;
}
const marks = (res) => res.diagnostics.map((d) => ({ from: d.from, to: d.to, severity: d.severity, message: d.message, source: d.source }));
const yamlLinter = linter(() => marks(runAnalysis()), { delay: 350 });
/* Checks again now and redraws the marks; for when the rules change (schema, hints, version) but the text has not. */
function relint() { const res = runAnalysis(); view.dispatch(setDiagnostics(view.state, marks(res))); return res; }

const onUpdate = EditorView.updateListener.of((u) => {
  const tab = S.active;
  if (!tab) return;
  if (u.docChanged) {
    const d = isDirty(tab);
    if (d !== tab.shownDirty) { tab.shownDirty = d; renderTabs(); }
    queueSession();
    if (S.results && S.set.bottom && S.set.bottomTab === 'results') refreshResults();
  }
  if (u.docChanged || u.selectionSet) { updateStatus(); updateTools(); }
});

function extensions(tab) {
  return [
    lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(),
    foldGutter({ markerDOM: (open) => { const s = icon(open ? 'caret-down' : 'caret-right'); s.className = 'ic cm-fold-ic'; s.title = open ? 'Fold' : 'Unfold'; return s; } }),
    drawSelection(), dropCursor(), EditorState.allowMultipleSelections.of(true), indentOnInput(), bracketMatching(), closeBrackets(),
    rectangularSelection(), crosshairCursor(), highlightActiveLine(), highlightSelectionMatches(),
    autocompletion({ override: [aliasComplete], icons: false }),
    yaml(), syntaxHighlighting(colours), scalarColours, theme,
    search({ top: true, createPanel: createFindPanel }),
    cRuler.of(confRuler()), guideLayer,
    lintGutter(), yamlLinter,
    keymap.of([{ key: 'Enter', run: enterKey }, { key: 'Tab', run: tabKey, shift: indentLess }, { key: 'Mod-d', run: selectNextOccurrence, preventDefault: true }, ...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap]),
    EditorView.domEventHandlers({ mousedown(e, v) {
      if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false;
      const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos == null || !aliasAt(v.state, pos)) return false;
      e.preventDefault(); gotoAnchor(pos); return true;
    } }),
    onUpdate,
    cWrap.of(confWrap()), cSpace.of(confSpace()), cIndent.of(confIndent(tab)), cDark.of(confDark())
  ];
}
function applySettings() {
  document.documentElement.setAttribute('data-app-theme', S.set.theme);
  document.documentElement.style.setProperty('--ed-size', S.set.fontSize + 'px');
  document.body.classList.toggle('no-side', !S.set.side);
  document.body.classList.toggle('no-bottom', !S.set.bottom);
  $('#side').style.width = S.set.sideW + 'px';
  $('#bottom').style.height = S.set.bottomH + 'px';
  for (const b of document.querySelectorAll('.btab')) b.classList.toggle('on', b.dataset.btab === S.set.bottomTab);
  $('#problems').classList.toggle('on', S.set.bottomTab === 'problems');
  $('#results').classList.toggle('on', S.set.bottomTab === 'results');
  if (view && S.active) {
    view.dispatch({ effects: [cWrap.reconfigure(confWrap()), cSpace.reconfigure(confSpace()), cIndent.reconfigure(confIndent(S.active)), cDark.reconfigure(confDark()), cRuler.reconfigure(confRuler())] });
    view.requestMeasure();
  }
  updateTools(); updateStatus(); saveSettings();
}

/* ---------- tabs ---------- */
function makeTab(o) {
  const tab = { id: o.id || 't' + S.seq++, name: o.name, handle: o.handle || null, mtime: o.mtime || 0, eol: o.eol || 'LF', indent: o.indent || 2, schema: null, analysis: null, rows: null, collapsed: new Set(), scroll: 0, shownDirty: false };
  tab.state = EditorState.create({ doc: o.text || '', extensions: extensions(tab) });
  tab.saved = o.savedText == null ? tab.state.doc : Text.of(o.savedText.split(/\r\n?|\n/));
  tab.shownDirty = !tab.state.doc.eq(tab.saved);
  S.tabs.push(tab);
  return tab;
}
function untitledName(ext) {
  for (let n = 1; ; n++) { const name = 'untitled-' + n + (ext || '.yaml'); if (!S.tabs.some((x) => x.name === name)) return name; }
}
function activate(tab) {
  const old = S.active;
  let q = null, open = false;
  if (old && old !== tab && S.tabs.includes(old)) { old.state = view.state; old.scroll = view.scrollDOM.scrollTop; }
  if (old && view) { q = getSearchQuery(view.state); open = searchPanelOpen(view.state); }
  S.active = tab;
  if (old !== tab) view.setState(tab.state);
  applySettings();
  if (q && old !== tab) { view.dispatch({ effects: setSearchQuery.of(q) }); if (open && !searchPanelOpen(view.state)) openSearchPanel(view); }
  const top = tab.scroll;
  requestAnimationFrame(() => { view.scrollDOM.scrollTop = top; });
  renderTabs(); renderProblems(); renderOutline(); updateStatus(); updateTools(); countNow();
  if (rulerUI) rulerUI.sync();
  view.focus(); queueSession();
}
function renderTabs() {
  $('#tabs').replaceChildren(...S.tabs.map((tab) => h('div', { class: 'tab' + (tab === S.active ? ' on' : '') + (isDirty(tab) ? ' dirty' : ''), role: 'tab', title: tab.name + (tab.handle ? '' : ' (not saved to a file)'), 'data-tab': tab.id,
    onclick: () => activate(tab), onauxclick: (e) => { if (e.button === 1) closeTab(tab); } },
  icon('file-text'), h('span', { class: 'tname' }, tab.name),
  h('button', { class: 'tclose', title: 'Close', onclick: (e) => { e.stopPropagation(); closeTab(tab); } }, icon('x')))),
  h('button', { class: 'tadd', title: 'New', onclick: () => C.new() }, icon('file-plus')));
  const a = S.active;
  document.title = a ? a.name + (isDirty(a) ? ' •' : '') + ' - ' + APP : APP;
  const on = $('#tabs .tab.on');
  if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
async function closeTab(tab) {
  if (S.active !== tab) activate(tab);
  if (isDirty(tab)) {
    const a = await dialog({ title: 'Save changes?', body: tab.name + ' has changes that are not saved.', buttons: [{ label: 'Cancel', value: null }, { label: "Don't save", value: 'no' }, { label: 'Save', value: 'yes', primary: true }] });
    if (!a) return false;
    if (a === 'yes' && !(await save(tab))) return false;
  }
  const i = S.tabs.indexOf(tab);
  S.tabs.splice(i, 1);
  idb.del(tab.id);
  if (!S.tabs.length) makeTab({ name: untitledName() });
  S.active = null;
  activate(S.tabs[Math.min(i, S.tabs.length - 1)]);
  return true;
}
function setDoc(tab, text) {
  const st = stateOf(tab);
  const tr = { changes: { from: 0, to: st.doc.length, insert: text }, selection: { anchor: 0 } };
  if (tab === S.active) view.dispatch(tr); else tab.state = st.update(tr).state;
}
function markSaved(tab) { tab.saved = stateOf(tab).doc; tab.savedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); tab.shownDirty = false; renderTabs(); updateStatus(); queueSession(); }

/* ---------- session: open tabs survive a reload, including unsaved text ---------- */
function saveSession() {
  if (!S.active) return;
  S.sessionOk = store.set(SESSION, { active: S.active.id, seq: S.seq, tabs: S.tabs.map((x) => ({
    id: x.id, name: x.name, text: stateOf(x).doc.toString(), saved: isDirty(x) ? x.saved.toString() : null, eol: x.eol, indent: x.indent, mtime: x.mtime,
    schema: x.schema ? { name: x.schema.name, text: x.schema.text } : null })) });
}
const queueSession = debounce(saveSession, 700);
async function restoreSession() {
  const s = store.get(SESSION);
  if (!s || !Array.isArray(s.tabs) || !s.tabs.length) return false;
  S.seq = Math.max(s.seq || 1, 1);
  for (const x of s.tabs) {
    const tab = makeTab({ id: x.id, name: x.name, text: x.text, savedText: x.saved, eol: x.eol, indent: x.indent, mtime: x.mtime });
    tab.handle = (await idb.get(x.id)) || null;
    if (x.schema) try { tab.schema = { name: x.schema.name, text: x.schema.text, validate: compileSchema(parse(x.schema.text)[0].toJS()) }; } catch (e) { /* a schema that no longer compiles is dropped */ }
  }
  const want = S.tabs.find((x) => x.id === s.active) || S.tabs[0];
  S.active = null;
  return want;
}

/* ---------- files ---------- */
const TYPES = [{ description: 'YAML', accept: { 'text/yaml': ['.yaml', '.yml'] } }, { description: 'JSON', accept: { 'application/json': ['.json'] } }];
async function pickFiles(multiple, exts, description) {
  if (window.showOpenFilePicker) {
    try {
      const hs = await window.showOpenFilePicker({ multiple, types: [{ description, accept: { 'text/plain': exts } }] });
      return await Promise.all(hs.map(async (handle) => { const f = await handle.getFile(); return { name: f.name, text: await f.text(), handle, mtime: f.lastModified }; }));
    } catch (e) { if (e.name === 'AbortError') return []; }
  }
  return new Promise((res) => {
    const inp = h('input', { type: 'file', accept: exts.join(',') });
    inp.multiple = multiple;
    inp.onchange = async () => res(await Promise.all([...inp.files].map(async (f) => ({ name: f.name, text: await f.text(), handle: null, mtime: f.lastModified }))));
    inp.oncancel = () => res([]);
    inp.click();
  });
}
async function addFile(f) {
  if (f.handle) for (const x of S.tabs) if (x.handle && x.handle.isSameEntry && (await x.handle.isSameEntry(f.handle))) { activate(x); return x; }
  const text = f.text.replace(/^﻿/, '');
  const blank = S.active && !S.active.handle && !isDirty(S.active) && stateOf(S.active).doc.length === 0 ? S.active : null;
  const tab = makeTab({ name: f.name, text, handle: f.handle, mtime: f.handle ? f.mtime : 0, eol: /\r\n/.test(text) ? 'CRLF' : 'LF', indent: detectIndent(text) });
  if (f.handle) idb.set(tab.id, f.handle);
  if (blank) { S.tabs.splice(S.tabs.indexOf(blank), 1); idb.del(blank.id); S.active = null; }
  activate(tab);
  return tab;
}
async function dropFiles(dt) {
  const items = [...dt.items].filter((i) => i.kind === 'file');
  const got = items.map((i) => (i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null)));
  const files = items.map((i) => i.getAsFile());
  for (let i = 0; i < items.length; i++) {
    const handle = await got[i];
    if (handle && handle.kind !== 'file') continue;
    const f = handle ? await handle.getFile() : files[i];
    if (f) await addFile({ name: f.name, text: await f.text(), handle: handle || null, mtime: f.lastModified });
  }
}
const textFor = (tab) => stateOf(tab).doc.sliceString(0, undefined, tab.eol === 'CRLF' ? '\r\n' : '\n');
async function allowed(handle) {
  if (!handle.queryPermission) return true;
  let p = await handle.queryPermission({ mode: 'readwrite' });
  if (p !== 'granted') p = await handle.requestPermission({ mode: 'readwrite' });
  return p === 'granted';
}
async function writeTo(tab, handle) {
  const w = await handle.createWritable();
  await w.write(textFor(tab));
  await w.close();
  tab.mtime = (await handle.getFile()).lastModified;
}
async function reload(tab) {
  const f = await tab.handle.getFile();
  setDoc(tab, (await f.text()).replace(/^﻿/, ''));
  tab.mtime = f.lastModified;
  markSaved(tab);
}
async function save(tab, as) {
  tab = tab || S.active;
  try {
    if (!as && tab.handle) {
      if (!(await allowed(tab.handle))) { toast('Permission to write ' + tab.name + ' was not given', 'err'); return false; }
      // Optimistic concurrency: never write over a file that changed on disk without saying so.
      const f = await tab.handle.getFile();
      if (tab.mtime && f.lastModified !== tab.mtime) {
        const a = await dialog({ title: 'File changed on disk', body: tab.name + ' has changed on disk since it was opened or last saved here.', buttons: [{ label: 'Cancel', value: null }, { label: 'Reload from disk', value: 'reload' }, { label: 'Overwrite', value: 'over', primary: true }] });
        if (!a) return false;
        if (a === 'reload') { await reload(tab); return false; }
      }
      await writeTo(tab, tab.handle);
    } else if (window.showSaveFilePicker) {
      let handle;
      try { handle = await window.showSaveFilePicker({ suggestedName: tab.name, types: /\.json$/i.test(tab.name) ? [TYPES[1], TYPES[0]] : TYPES }); } catch (e) { if (e.name === 'AbortError') return false; throw e; }
      await writeTo(tab, handle);
      tab.handle = handle; tab.name = handle.name; idb.set(tab.id, handle);
    } else {
      // No file access in this browser: ask for a name and hand the text over as a download.
      const name = await dialog({ title: 'Save as', body: 'This browser saves through its downloads folder. File name:', input: tab.name, buttons: [{ label: 'Cancel', value: null }, { label: 'Save', value: true, primary: true }] });
      if (!name) return false;
      const a = h('a', { href: URL.createObjectURL(new Blob([textFor(tab)], { type: 'text/yaml' })), download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      tab.name = name;
    }
    markSaved(tab);
    toast('Saved ' + tab.name);
    return true;
  } catch (e) { toast('Could not save: ' + (e.message || e), 'err'); return false; }
}

/* ---------- moving about ---------- */
function jump(from, to) {
  const len = view.state.doc.length;
  from = Math.min(from, len); to = Math.min(to == null ? from : to, len);
  const effects = [EditorView.scrollIntoView(from, { y: 'center' })];
  foldedRanges(view.state).between(from, to, (a, b) => { effects.push(unfoldEffect.of({ from: a, to: b })); });
  view.dispatch({ selection: { anchor: from, head: to }, effects });
  view.focus();
}
function fullTree(state) { return ensureSyntaxTree(state, state.doc.length, 1500) || syntaxTree(state); }
function aliasAt(state, pos) {
  const tree = fullTree(state);
  let n = tree.resolveInner(pos, -1);
  if (n.name !== 'Alias') n = tree.resolveInner(pos, 1);
  return n.name === 'Alias' ? n : null;
}
function gotoAnchor(pos) {
  const st = view.state;
  const n = aliasAt(st, pos == null ? st.selection.main.head : pos);
  if (!n) { toast('Put the cursor on an alias (*name) first'); return; }
  const name = st.sliceDoc(n.from + 1, n.to);
  let best = null;
  fullTree(st).iterate({ enter: (a) => { if (a.name === 'Anchor' && a.from < n.from && st.sliceDoc(a.from + 1, a.to) === name) best = { from: a.from, to: a.to }; } });
  if (best) jump(best.from, best.to); else toast('No anchor &' + name + ' before this alias', 'err');
}
async function gotoLine() {
  const st = view.state, cur = st.doc.lineAt(st.selection.main.head);
  const v = await dialog({ title: 'Go to line', body: 'Line, or line:column (1 to ' + st.doc.lines + ')', input: String(cur.number), buttons: [{ label: 'Cancel', value: null }, { label: 'Go', value: true, primary: true }] });
  const m = v && /^\s*(\d+)(?:\s*[:,]\s*(\d+))?\s*$/.exec(v);
  if (!m) { if (v) toast('Not a line number: ' + v, 'err'); return; }
  const line = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, +m[1])));
  jump(line.from + Math.max(0, Math.min(line.length, (+m[2] || 1) - 1)));
}
function foldLevel(level) {
  unfoldAll(view);
  const st = view.state, unit = S.active.indent, effects = [];
  ensureSyntaxTree(st, st.doc.length, 3000);
  for (let i = 1; i <= st.doc.lines; i++) {
    const line = st.doc.line(i);
    const m = /^( *)[^\s#]/.exec(line.text);
    if (!m || Math.floor(m[1].length / unit) !== level - 1) continue;
    const r = foldable(st, line.from, line.to);
    if (r) effects.push(foldEffect.of(r));
  }
  if (effects.length) view.dispatch({ effects }); else toast('Nothing to fold at level ' + level);
}

/* ---------- find and replace ---------- */
function createFindPanel(v) {
  const q0 = getSearchQuery(v.state);
  const find = h('input', { type: 'text', placeholder: 'Find', spellcheck: 'false', 'main-field': 'true', 'aria-label': 'Find' });
  const repl = h('input', { type: 'text', placeholder: 'Replace', spellcheck: 'false', 'aria-label': 'Replace with' });
  find.value = q0.search; repl.value = q0.replace;
  const flags = { caseSensitive: q0.caseSensitive, wholeWord: q0.wholeWord, regexp: q0.regexp };
  const count = h('span', { class: 'fcount' });
  const toggle = (key, label, title) => { const b = h('button', { class: 'tg' + (flags[key] ? ' on' : ''), title, 'aria-pressed': String(flags[key]), onclick: () => { flags[key] = !flags[key]; b.classList.toggle('on', flags[key]); b.setAttribute('aria-pressed', String(flags[key])); commit(); find.focus(); } }, label); return b; };
  const fb = (ic, label, title, run) => h('button', { class: 'fb', title, onclick: () => { commit(); run(); } }, ic ? icon(ic) : null, label);
  const commit = () => {
    const q = new SearchQuery({ search: find.value, replace: repl.value, caseSensitive: flags.caseSensitive, wholeWord: flags.wholeWord, regexp: flags.regexp });
    if (!q.eq(getSearchQuery(v.state))) v.dispatch({ effects: setSearchQuery.of(q) });
    tally();
  };
  const tally = debounce(() => {
    const q = getSearchQuery(v.state);
    count.classList.toggle('bad', !!q.search && !q.valid);
    if (!q.search) { count.textContent = ''; return; }
    if (!q.valid) { count.textContent = 'Invalid pattern'; return; }
    const sel = v.state.selection.main, c = q.getCursor(v.state);
    let n = 0, cur = 0;
    while (!c.next().done) { n++; if (c.value.from === sel.from && c.value.to === sel.to) cur = n; if (n >= 9999) break; }
    count.textContent = !n ? 'No results' : (cur ? cur + ' of ' : '') + (n >= 9999 ? '9999+' : n) + (cur ? '' : ' found');
  }, 80);
  const close = () => { closeSearchPanel(v); v.focus(); };
  const dom = h('div', { class: 'find' + (wantReplace ? '' : ' no-replace'), onkeydown: (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter' && e.target === find) { e.preventDefault(); commit(); if (e.altKey) findAll(); else (e.shiftKey ? findPrevious : findNext)(v); }
    else if (e.key === 'Enter' && e.target === repl) { e.preventDefault(); commit(); replaceNext(v); }
  } },
  h('div', { class: 'frow' },
    h('div', { class: 'field' }, find, toggle('caseSensitive', 'Aa', 'Match case'), toggle('wholeWord', '“ab”', 'Whole word'), toggle('regexp', '.*', 'Regular expression')),
    h('div', { class: 'acts' }, count,
      fb('arrow-up', null, 'Previous match (Shift+Enter)', () => findPrevious(v)), fb('arrow-down', null, 'Next match (Enter)', () => findNext(v)),
      fb('list-magnifying-glass', 'Find all', 'List every match (Alt+Enter)', () => findAll()),
      h('button', { class: 'fb', title: 'Show or hide replace', onclick: () => { wantReplace = !wantReplace; dom.classList.toggle('no-replace', !wantReplace); (wantReplace ? repl : find).focus(); } }, icon('swap')),
      h('button', { class: 'fb', title: 'Close (Escape)', onclick: close }, icon('x')))),
  h('div', { class: 'frow rrow' },
    h('div', { class: 'field' }, repl),
    h('div', { class: 'acts' }, fb(null, 'Replace', 'Replace this match (Enter)', () => replaceNext(v)), fb(null, 'Replace all', 'Replace every match', () => { const before = v.state.doc; replaceAll(v); if (v.state.doc.eq(before)) toast('Nothing to replace'); }))));
  find.addEventListener('input', commit);
  repl.addEventListener('input', commit);
  const ui = { dom, top: true,
    showReplace(on) { dom.classList.toggle('no-replace', !on); },
    mount() { findUI = ui; find.select(); tally(); },
    update(u) {
      for (const tr of u.transactions) for (const e of tr.effects) if (e.is(setSearchQuery)) {
        if (find.value !== e.value.search) find.value = e.value.search;
        if (repl.value !== e.value.replace) repl.value = e.value.replace;
      }
      if (u.docChanged || u.selectionSet || u.transactions.length) tally();
    },
    destroy() { if (findUI === ui) findUI = null; } };
  return ui;
}
function openFind(replace) {
  wantReplace = replace;
  openSearchPanel(view);
  if (findUI) findUI.showReplace(replace);
}
function findAll() {
  const q = getSearchQuery(view.state);
  if (!q.search || !q.valid) { toast(q.search ? 'The pattern is not valid' : 'Type something to find first'); return; }
  S.results = { spec: { search: q.search, caseSensitive: q.caseSensitive, wholeWord: q.wholeWord, regexp: q.regexp } };
  S.set.bottom = true; S.set.bottomTab = 'results';
  applySettings();
  renderResults();
}
function renderResults() {
  const box = $('#results');
  if (!S.results) { box.replaceChildren(h('div', { class: 'empty' }, 'Use Find all to list every match here.')); $('#count-results').textContent = '0'; return; }
  const st = view.state, q = new SearchQuery(S.results.spec), rows = [];
  let n = 0;
  if (q.valid) {
    const c = q.getCursor(st);
    while (!c.next().done) {
      n++;
      if (rows.length >= 2000) continue;
      const { from, to } = c.value, line = st.doc.lineAt(from);
      const a = Math.max(line.from, from - 60), b = Math.min(line.to, Math.max(to, from) + 120);
      rows.push(h('div', { class: 'row', title: 'Go to line ' + line.number, onclick: () => jump(from, to) },
        h('span', { class: 'ln' }, 'Ln ' + line.number), h('span', { class: 'msg' }, st.sliceDoc(a, from), h('mark', {}, st.sliceDoc(from, Math.min(to, b))), st.sliceDoc(Math.min(to, b), b))));
    }
  }
  $('#count-results').textContent = String(n);
  box.replaceChildren(h('div', { class: 'rhead' }, n + (n === 1 ? ' match' : ' matches') + ' for "' + S.results.spec.search + '" in ' + S.active.name + (n > rows.length ? ' (first ' + rows.length + ' shown)' : '')), ...rows);
}
const refreshResults = debounce(renderResults, 300);

/* ---------- panels ---------- */
const SEV = { error: 'x-circle', warning: 'warning', info: 'info' };
function renderProblems() {
  const a = S.active && S.active.analysis, list = a ? a.diagnostics : [];
  $('#count-problems').textContent = String(list.length);
  if (!list.length) { $('#problems').replaceChildren(h('div', { class: 'row ok' }, icon('check-circle'), h('span', { class: 'msg' }, a ? 'No problems found' + (S.active.schema ? ' (checked against ' + S.active.schema.name + ')' : '') : 'Checking...'))); return; }
  $('#problems').replaceChildren(...list.slice(0, 1000).map((d) => {
    const line = a.doc.lineAt(Math.min(d.from, a.doc.length));
    return h('div', { class: 'row ' + d.severity, title: d.message, onclick: () => jump(d.from, d.to) }, icon(SEV[d.severity] || 'info'),
      h('span', { class: 'msg' }, d.message), h('span', { class: 'src' }, d.source), h('span', { class: 'loc' }, 'Ln ' + line.number + ', Col ' + (d.from - line.from + 1)));
  }));
}
const KIND = { map: 'brackets-curly', seq: 'brackets-square', scalar: 'text-aa', alias: 'anchor' };
function renderOutline() {
  const tab = S.active, box = $('#outline');
  if (!tab || !S.set.side) return;
  if (!tab.analysis) { box.replaceChildren(); return; }
  if (!tab.rows) tab.rows = outline(tab.analysis.docs);
  const filter = $('#outline-filter').value.trim().toLowerCase();
  const out = [];
  let hide = -1;
  for (const r of tab.rows) {
    if (filter) { if (!(r.label + ' ' + r.value).toLowerCase().includes(filter)) continue; }
    else { if (hide >= 0 && r.depth > hide) continue; hide = tab.collapsed.has(r.id) ? r.depth : -1; }
    const shut = tab.collapsed.has(r.id);
    out.push(h('div', { class: 'orow', 'data-id': r.id, style: 'padding-left:' + (6 + (filter ? 0 : r.depth) * 14) + 'px', title: r.label + (r.value ? ': ' + r.value : ''), onclick: () => jump(r.from) },
      h('span', { class: 'tw', onclick: (e) => { if (!r.kids || filter) return; e.stopPropagation(); if (shut) tab.collapsed.delete(r.id); else tab.collapsed.add(r.id); renderOutline(); } }, r.kids && !filter ? icon(shut ? 'caret-right' : 'caret-down') : null),
      h('span', { class: 'ic kind' }, icon(KIND[r.kind])), h('span', { class: 'ol' }, r.label), r.kind === 'map' && r.value.startsWith('{') || r.kind === 'seq' || !r.value ? h('span', { class: 'ov' }, r.value) : h('span', { class: 'ov' }, r.kind === 'map' ? r.value : '= ' + r.value)));
  }
  if (!out.length) out.push(h('div', { class: 'empty' }, filter ? 'Nothing matches the filter.' : tab.analysis.docs.some((d) => d.errors.length) ? 'Fix the syntax errors to see the outline.' : 'The outline shows the keys of the document.'));
  if (tab.rows.length >= 5000) out.push(h('div', { class: 'empty' }, 'Only the first 5000 nodes are shown.'));
  box.replaceChildren(...out);
  markOutline();
}
let curRow = null;
function markOutline() {
  const tab = S.active;
  if (!tab || !S.set.side || !tab.analysis || tab.analysis.doc !== view.state.doc) return;
  const at = pathAt(tab.analysis.docs, view.state.selection.main.head);
  if (curRow) curRow.classList.remove('cur');
  curRow = null;
  if (!at) return;
  for (let p = at.path; ; p = p.slice(0, -1)) {
    const el = $('#outline').querySelector('[data-id="' + CSS.escape(outlineId(at.doc, p)) + '"]');
    if (el) { curRow = el; el.classList.add('cur'); el.scrollIntoView({ block: 'nearest' }); break; }
    if (!p.length) break;
  }
}

/* ---------- status bar ---------- */
const st = {};
function buildStatus() {
  const item = (id, title, run) => { const e = h(run ? 'button' : 'span', { class: 'sitem', id: 'st-' + id, title, onclick: run || null }); st[id] = e; return e; };
  $('#status').append(
    item('save', 'Save status; click to save', () => C.save()),
    item('problems', 'Show or hide the problems panel', () => C.toggleBottom()),
    item('path', 'Path at the cursor; click to copy', () => C.copyPath()),
    h('span', { class: 'grow' }),
    item('pos', 'Cursor position; click to go to a line', () => gotoLine()),
    item('counts', 'Lines, words and characters in this file'),
    item('docs', 'Documents in this file'),
    item('wrap', 'Word wrap; click to turn on or off', () => C.wrap()),
    item('indent', 'Indent size; click to change', () => C.indent(S.active.indent === 2 ? 4 : 2)),
    item('eol', 'Line endings; click to change', () => { S.active.eol = S.active.eol === 'LF' ? 'CRLF' : 'LF'; updateStatus(); queueSession(); toast('Line endings will be saved as ' + S.active.eol); }),
    item('enc', 'Files are read and written as UTF-8'),
    item('ver', 'YAML version; click to change', () => C.version(S.set.version === '1.2' ? '1.1' : '1.2')),
    item('schema', 'JSON Schema for this tab; click to load one', () => C.loadSchema()));
  st.enc.textContent = 'UTF-8';
}
function updateStatus() {
  const tab = S.active;
  if (!tab || !view || !st.pos) return;
  const s = view.state, sel = s.selection.main, line = s.doc.lineAt(sel.head);
  st.pos.textContent = 'Ln ' + line.number + ', Col ' + (sel.head - line.from + 1) + (sel.empty ? '' : ' (' + (sel.to - sel.from) + ' selected)') + (s.selection.ranges.length > 1 ? ' ' + s.selection.ranges.length + ' cursors' : '');
  const dirty = isDirty(tab);
  st.save.className = 'sitem ' + (dirty ? 'warn' : tab.handle || tab.savedAt ? 'ok' : '');
  st.save.replaceChildren(icon(dirty ? 'floppy-disk' : 'check'), dirty ? 'Unsaved changes' : tab.savedAt ? 'Saved ' + tab.savedAt : tab.handle ? 'Saved' : 'Not saved to a file');
  st.wrap.textContent = 'Wrap: ' + (S.set.wrap ? 'on' : 'off');
  if (tab.counted !== s.doc) updateCounts();
  st.indent.textContent = 'Spaces: ' + tab.indent;
  st.eol.textContent = tab.eol;
  st.ver.textContent = 'YAML ' + S.set.version;
  st.schema.textContent = tab.schema ? 'Schema: ' + tab.schema.name : 'No schema';
  const a = tab.analysis;
  if (a) {
    const e = a.diagnostics.filter((d) => d.severity === 'error').length, w = a.diagnostics.filter((d) => d.severity === 'warning').length, i = a.diagnostics.length - e - w;
    st.problems.className = 'sitem ' + (e ? 'err' : w ? 'warn' : 'ok');
    st.problems.replaceChildren(icon(e ? 'x-circle' : w ? 'warning' : 'check-circle'), e || w || i ? [e && plural(e, 'error'), w && plural(w, 'warning'), i && plural(i, 'hint')].filter(Boolean).join(', ') : 'Valid YAML');
    st.docs.textContent = plural(a.docs.length, 'document');
    if (a.doc === s.doc) { const at = pathAt(a.docs, sel.head); st.path.textContent = at ? (a.docs.length > 1 ? 'doc ' + (at.doc + 1) + (at.path.length ? ': ' : '') : '') + formatPath(at.path) : ''; markOutline(); }
  } else { st.problems.className = 'sitem'; st.problems.textContent = ''; st.docs.textContent = ''; st.path.textContent = ''; }
}

/* Counting words reads the whole text, so it waits for a pause in typing. */
function countNow() {
  const tab = S.active;
  if (!tab || !view) return;
  const doc = view.state.doc, n = (k) => k.toLocaleString('en-AU');
  tab.counted = doc;
  st.counts.textContent = n(doc.lines) + (doc.lines === 1 ? ' line, ' : ' lines, ') + n((doc.toString().match(/\S+/g) || []).length) + ' words, ' + n(doc.length) + ' chars';
}
const updateCounts = debounce(countNow, 200);

/* ---------- commands ---------- */
function replaceAllText(text, what) {
  const s = view.state;
  if (text === s.doc.toString()) { toast('Nothing to change: already ' + what); return; }
  const line = Math.min(s.doc.lineAt(s.selection.main.head).number, Text.of(text.split('\n')).lines);
  view.dispatch({ changes: { from: 0, to: s.doc.length, insert: text }, userEvent: 'input' });
  jump(view.state.doc.line(line).from);
}
function attempt(fn) { try { return fn(); } catch (e) { toast(e.message || String(e), 'err'); S.set.bottom = true; S.set.bottomTab = 'problems'; applySettings(); return undefined; } }
const opts = () => ({ version: S.set.version, indent: S.active.indent });
function lineEdit(re, fix) {
  const s = view.state, changes = [];
  for (let i = 1; i <= s.doc.lines; i++) { const l = s.doc.line(i), m = re.exec(l.text); if (m && m[0].length) changes.push({ from: l.from + m.index, to: l.from + m.index + m[0].length, insert: fix(m[0]) }); }
  if (changes.length) view.dispatch({ changes, userEvent: 'input' });
  return changes.length;
}
const SAMPLE = `# A sample that shows what YAML Studio checks and colours.
defaults: &defaults
  image: registry.example.com/app:1.4.2
  replicas: 3
  debug: false
  timeout: 2.5

services:
  web:
    <<: *defaults
    ports: [80, 443]
    env:
      LOG_LEVEL: info
      FEATURE_FLAG: yes        # a hint: a boolean to YAML 1.1 parsers
  worker:
    <<: *defaults
    replicas: 1
    command: |
      ./run-worker --queue default
      echo done
    owner: ~
---
# A second document in the same file.
kind: Release
notes: >
  Folded text keeps
  on one line.
tags: !!set {stable, lts}
`;

const C = {
  new() { activate(makeTab({ name: untitledName() })); },
  async open() { for (const f of await pickFiles(true, ['.yaml', '.yml', '.json', '.txt'], 'YAML and JSON')) await addFile(f); },
  save() { return save(S.active, false); },
  saveAs() { return save(S.active, true); },
  async saveAll() { for (const x of S.tabs.slice()) if (isDirty(x) || !x.handle && stateOf(x).doc.length) { activate(x); if (!(await save(x))) break; } },
  async revert() {
    const tab = S.active;
    if (!isDirty(tab) && !tab.handle) { toast('Nothing to revert'); return; }
    const a = await dialog({ title: 'Revert ' + tab.name + '?', body: tab.handle ? 'The file is read again from disk and changes made here are dropped.' : 'Changes since the last save are dropped.', buttons: [{ label: 'Cancel', value: null }, { label: 'Revert', value: true, primary: true }] });
    if (!a) return;
    try { if (tab.handle) await reload(tab); else { setDoc(tab, tab.saved.toString()); markSaved(tab); } } catch (e) { toast('Could not revert: ' + e.message, 'err'); }
  },
  close() { return closeTab(S.active); },
  undo() { undo(view); }, redo() { redo(view); },
  async cut() { const r = view.state.selection.main; if (r.empty) return; await C.copy(); view.dispatch(view.state.replaceSelection(''), { userEvent: 'delete.cut' }); },
  async copy() { const s = view.state; const text = s.selection.ranges.map((r) => s.sliceDoc(r.from, r.to)).join('\n'); if (text) try { await navigator.clipboard.writeText(text); } catch (e) { toast('The browser did not allow copying', 'err'); } },
  async paste() { try { const text = await navigator.clipboard.readText(); view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.paste', scrollIntoView: true }); } catch (e) { toast('The browser did not allow pasting; use ' + (isMac ? 'Cmd' : 'Ctrl') + '+V', 'err'); } },
  selectAll() { selectAll(view); },
  comment() { toggleComment(view); },
  indentMore() { indentMore(view); }, indentLess() { indentLess(view); },
  trim() { const n = lineEdit(/[ \t]+$/, () => ''); toast(n ? 'Trimmed ' + plural(n, 'line') : 'No trailing whitespace'); },
  untab() { const n = lineEdit(/^[ \t]*\t[ \t]*/, (m) => m.replace(/\t/g, ' '.repeat(S.active.indent))); toast(n ? 'Converted tabs on ' + plural(n, 'line') : 'No tabs in the indentation'); },
  find() { openFind(false); }, replace() { openFind(true); },
  findNext() { findNext(view); }, findPrev() { findPrevious(view); },
  findAll() { if (!searchPanelOpen(view.state)) openFind(false); if (getSearchQuery(view.state).search) findAll(); },
  gotoLine, gotoAnchor() { gotoAnchor(); },
  nextProblem() { if (!nextDiagnostic(view)) toast('No problems to go to'); },
  wrap() { S.set.wrap = !S.set.wrap; applySettings(); },
  whitespace() { S.set.whitespace = !S.set.whitespace; applySettings(); },
  toggleSide() { S.set.side = !S.set.side; applySettings(); renderOutline(); },
  toggleBottom() { S.set.bottom = !S.set.bottom; applySettings(); },
  ruler() { S.set.ruler = !S.set.ruler; applySettings(); },
  guides() { S.set.showGuides = !S.set.showGuides; saveSettings(); redrawGuides(); },
  addGuide() { const s = view.state, head = s.selection.main.head; const col = head - s.doc.lineAt(head).from; if (col < 1) toast('Put the cursor at the column for the guide first (not the start of a line)'); else G.add(col); },
  removeGuide() { const s = view.state, head = s.selection.main.head; const col = head - s.doc.lineAt(head).from; if (guideCols().includes(col)) G.remove(col); else toast('No guide at the cursor column; double-click a guide on the ruler to remove it'); },
  indentGuides() { G.set([1, 2, 3, 4, 5, 6].map((n) => n * S.active.indent)); },
  clearGuides() { G.set([]); },
  foldAll() { foldAll(view); }, unfoldAll() { unfoldAll(view); },
  zoom(d) { S.set.fontSize = d ? Math.max(9, Math.min(32, S.set.fontSize + d)) : 15; applySettings(); },
  theme(name) { S.set.theme = name || (S.set.theme === 'dark' ? 'light' : 'dark'); applySettings(); },
  validate() {
    const res = relint();
    S.set.bottom = true; S.set.bottomTab = 'problems'; applySettings();
    const e = res.diagnostics.filter((d) => d.severity === 'error').length, rest = res.diagnostics.length - e;
    if (e) toast(plural(e, 'error') + ' found' + (rest ? ', and ' + plural(rest, 'other problem') : ''), 'err');
    else toast('Valid YAML: ' + plural(res.docs.length, 'document') + (S.active.schema ? ', matches ' + S.active.schema.name : '') + (rest ? ', ' + plural(rest, 'hint') : ''));
  },
  format() { const out = attempt(() => format(view.state.doc.toString(), opts())); if (out != null) replaceAllText(out, 'formatted'); },
  sortKeys() { const out = attempt(() => format(view.state.doc.toString(), { ...opts(), sortKeys: true })); if (out != null) replaceAllText(out, 'sorted'); },
  toJSON() { const out = attempt(() => toJSON(view.state.doc.toString(), opts())); if (out != null) activate(makeTab({ name: untitledName('.json'), text: out, savedText: '', indent: S.active.indent })); },
  toYAML() { const out = attempt(() => toBlockYAML(view.state.doc.toString(), opts())); if (out != null) activate(makeTab({ name: untitledName('.yaml'), text: out, savedText: '', indent: S.active.indent })); },
  async loadSchema() {
    const [f] = await pickFiles(false, ['.json', '.yaml', '.yml'], 'JSON Schema');
    if (!f) return;
    try {
      const docs = parse(f.text);
      if (!docs.length || docs[0].errors.length) throw new Error('it is not valid JSON or YAML');
      S.active.schema = { name: f.name, text: f.text, validate: compileSchema(docs[0].toJS()) };
      queueSession(); C.validate();
    } catch (e) { toast('Could not use ' + f.name + ': ' + (e.message || e), 'err'); }
  },
  clearSchema() { S.active.schema = null; queueSession(); relint(); },
  hints() { S.set.hints = !S.set.hints; saveSettings(); relint(); },
  version(v) { S.set.version = v; saveSettings(); relint(); },
  indent(n) { S.active.indent = n; applySettings(); queueSession(); },
  async copyPath() {
    const a = S.active.analysis, at = a && a.doc === view.state.doc ? pathAt(a.docs, view.state.selection.main.head) : null;
    const p = at ? formatPath(at.path) : '';
    if (!p) { toast('No path at the cursor'); return; }
    try { await navigator.clipboard.writeText(p); toast('Copied ' + p); } catch (e) { toast(p); }
  },
  sample() { activate(makeTab({ name: untitledName(), text: SAMPLE, savedText: '' })); },
  keys() {
    const rows = [['Save, Save as', 'Mod+S, Mod+Shift+S'], ['Open, New, Close tab', 'Mod+O, Alt+N, Alt+W'], ['Find, Replace', 'Mod+F, Mod+Alt+F'], ['Next, previous match', isMac ? 'Mod+G, Mod+Shift+G' : 'F3, Shift+F3'], ['Find all (in the find box)', 'Alt+Enter'],
      ['Go to line', isMac ? 'Ctrl+G' : 'Mod+G'], ['Go to the anchor of an alias', 'F12 or Mod+click'], ['Next problem', 'F8'], ['Validate', 'Alt+V'], ['Format document', 'Shift+Alt+F'], ['Toggle comment', 'Mod+/'],
      ['Fold, unfold at the cursor', isMac ? 'Mod+Alt+[, Mod+Alt+]' : 'Mod+Shift+[, Mod+Shift+]'], ['Select next occurrence', 'Mod+D'], ['Add a cursor', 'Mod+click'], ['Column selection', 'Alt+drag'], ['Move line up, down', 'Alt+Up, Alt+Down'], ['Copy line up, down', 'Shift+Alt+Up, Shift+Alt+Down'], ['Delete line', 'Mod+Shift+K'],
      ['Word wrap', 'Alt+Z'], ['Zoom in, out, reset', 'Alt+=, Alt+-, Alt+0']];
    dialog({ title: 'Keyboard shortcuts', wide: true, body: h('table', { class: 'keys' }, rows.map(([a, b]) => h('tr', {}, h('td', {}, a), h('td', {}, b.split(', ').map(keyLabel).join('   '))))) });
  },
  about() {
    dialog({ title: 'About ' + APP, body: h('div', {}, h('p', {}, h('strong', {}, APP + ' ' + __VERSION__)), h('p', {}, 'A YAML editor in one HTML file. It works offline and files stay on this computer.'),
      h('p', { class: 'muted' }, 'Built with ' + Object.entries(__LIBS__).map(([k, v]) => k + ' ' + v).join(', ') + ', the Ubuntu Mono font and Phosphor Icons.')) });
  }
};

/* ---------- menus, toolbar, shortcuts ---------- */
const keyLabel = (k) => (isMac ? k.replace(/Mod\+?/, '⌘').replace(/Shift\+?/, '⇧').replace(/Alt\+?/, '⌥').replace(/Ctrl\+?/, '⌃') : k.replace('Mod', 'Ctrl'));
const m = (label, run, key, ic, more) => Object.assign({ label, run, key, icon: ic }, more);
const MENUS = [
  ['File', () => [m('New', C.new, 'Alt+N', 'file-plus'), m('Open...', C.open, 'Mod+O', 'folder-open'), '-', m('Save', C.save, 'Mod+S', 'floppy-disk'), m('Save as...', C.saveAs, 'Mod+Shift+S', 'floppy-disk-back'), m('Save all', C.saveAll, null, 'files'), '-',
    m('Revert to saved', C.revert), m('Close tab', C.close, 'Alt+W', 'x')]],
  ['Edit', () => [m('Undo', C.undo, 'Mod+Z', 'arrow-counter-clockwise', { disabled: () => !undoDepth(view.state) }), m('Redo', C.redo, isMac ? 'Mod+Shift+Z' : 'Mod+Y', 'arrow-clockwise', { disabled: () => !redoDepth(view.state) }), '-',
    m('Cut', C.cut, 'Mod+X'), m('Copy', C.copy, 'Mod+C', 'copy'), m('Paste', C.paste, 'Mod+V'), m('Select all', C.selectAll, 'Mod+A'), '-',
    m('Toggle comment', C.comment, 'Mod+/', 'hash'), m('Indent', C.indentMore, 'Tab', 'text-indent'), m('Outdent', C.indentLess, 'Shift+Tab'), '-',
    m('Trim trailing whitespace', C.trim), m('Convert tabs to spaces', C.untab)]],
  ['Find', () => [m('Find...', C.find, 'Mod+F', 'magnifying-glass'), m('Replace...', C.replace, 'Mod+Alt+F', 'swap'), m('Find next', C.findNext, isMac ? 'Mod+G' : 'F3'), m('Find previous', C.findPrev, isMac ? 'Mod+Shift+G' : 'Shift+F3'), m('Find all', C.findAll, null, 'list-magnifying-glass'), '-',
    m('Go to line...', C.gotoLine, isMac ? 'Ctrl+G' : 'Mod+G'), m('Go to anchor', C.gotoAnchor, 'F12', 'anchor'), m('Next problem', C.nextProblem, 'F8')]],
  ['View', () => [m('Word wrap', C.wrap, 'Alt+Z', 'text-align-left', { checked: () => S.set.wrap }), m('Show whitespace', C.whitespace, null, 'paragraph', { checked: () => S.set.whitespace }),
    m('Outline', C.toggleSide, null, 'tree-structure', { checked: () => S.set.side }), m('Problems and results', C.toggleBottom, null, 'rows', { checked: () => S.set.bottom }), '-',
    m('Ruler', C.ruler, null, 'ruler', { checked: () => S.set.ruler }), m('Vertical guides', C.guides, null, null, { checked: () => S.set.showGuides }),
    m('Add guide at cursor column', C.addGuide, null, null, { disabled: () => guideCols().length >= MAX_GUIDES }), m('Remove guide at cursor column', C.removeGuide),
    m('Place guides at the indent stops', C.indentGuides), m('Remove all guides', C.clearGuides, null, null, { disabled: () => !guideCols().length }), '-',
    m('Fold all', C.foldAll, null, 'arrows-in-line-vertical'), m('Unfold all', C.unfoldAll, null, 'arrows-out-line-vertical'), ...[1, 2, 3, 4].map((n) => m('Fold to level ' + n, () => foldLevel(n))), '-',
    m('Zoom in', () => C.zoom(1), 'Alt+='), m('Zoom out', () => C.zoom(-1), 'Alt+-'), m('Reset zoom', () => C.zoom(0), 'Alt+0'), '-',
    m('Light theme', () => C.theme('light'), null, 'sun', { checked: () => S.set.theme === 'light' }), m('Dark theme', () => C.theme('dark'), null, 'moon', { checked: () => S.set.theme === 'dark' })]],
  ['YAML', () => [m('Validate', C.validate, 'Alt+V', 'shield-check'), m('Format document', C.format, 'Shift+Alt+F', 'magic-wand'), m('Sort keys', C.sortKeys, null, 'sort-ascending'), '-',
    m('Convert to JSON (new tab)', C.toJSON, null, 'brackets-curly'), m('Convert JSON to YAML (new tab)', C.toYAML, null, 'list-bullets'), '-',
    m('Load JSON Schema...', C.loadSchema, null, 'list-checks'), m('Clear schema', C.clearSchema, null, null, { disabled: () => !S.active.schema }), '-',
    m('Style hints', C.hints, null, 'info', { checked: () => S.set.hints }),
    m('YAML 1.2', () => C.version('1.2'), null, null, { checked: () => S.set.version === '1.2' }), m('YAML 1.1', () => C.version('1.1'), null, null, { checked: () => S.set.version === '1.1' }),
    m('Indent with 2 spaces', () => C.indent(2), null, null, { checked: () => S.active.indent === 2 }), m('Indent with 4 spaces', () => C.indent(4), null, null, { checked: () => S.active.indent === 4 }), '-',
    m('Copy path at cursor', C.copyPath, null, 'copy')]],
  ['Help', () => [m('Keyboard shortcuts', C.keys, null, 'question'), m('Open a sample document', C.sample, null, 'file-text'), '-', m('About ' + APP, C.about, null, 'info')]]
];
function buildMenus() {
  const nav = $('#menus');
  let open = null;
  const close = () => { if (open) { open.btn.classList.remove('on'); open.pop.remove(); open = null; } };
  const show = (btn, items) => {
    close();
    const pop = h('div', { class: 'menu', role: 'menu' }, items().map((it) => (it === '-' ? h('div', { class: 'sep' }) : h('button', { class: 'mi', role: 'menuitem', disabled: !!(it.disabled && it.disabled()), onclick: () => { close(); view.focus(); it.run(); } },
      h('span', { class: 'mcheck' }, it.checked ? (it.checked() ? icon('check') : null) : it.icon ? icon(it.icon) : null), h('span', { class: 'ml' }, it.label), h('span', { class: 'mk' }, it.key ? keyLabel(it.key) : '')))));
    const r = btn.getBoundingClientRect();
    pop.style.left = r.left + 'px'; pop.style.top = r.bottom + 2 + 'px';
    document.body.append(pop); btn.classList.add('on');
    open = { btn, pop };
  };
  for (const [name, items] of MENUS) {
    const btn = h('button', { class: 'mbtn', 'aria-haspopup': 'menu', 'data-menu': name.toLowerCase(), onclick: () => (open && open.btn === btn ? close() : show(btn, items)), onmouseenter: () => { if (open && open.btn !== btn) show(btn, items); } }, name);
    nav.append(btn);
  }
  document.addEventListener('mousedown', (e) => { if (open && !open.pop.contains(e.target) && !e.target.closest('.mbtn')) close(); });
  document.addEventListener('keydown', (e) => { if (open && e.key === 'Escape') { close(); view.focus(); } });
  window.addEventListener('blur', close);
}
const TOOLS = [['new', 'file-plus', 'New', C.new, 'Alt+N'], ['open', 'folder-open', 'Open', C.open, 'Mod+O'], ['save', 'floppy-disk', 'Save', C.save, 'Mod+S'], ['save-as', 'floppy-disk-back', 'Save as', C.saveAs, 'Mod+Shift+S'], '|',
  ['undo', 'arrow-counter-clockwise', 'Undo', C.undo, 'Mod+Z'], ['redo', 'arrow-clockwise', 'Redo', C.redo, isMac ? 'Mod+Shift+Z' : 'Mod+Y'], '|',
  ['find', 'magnifying-glass', 'Find', C.find, 'Mod+F'], ['replace', 'swap', 'Find and replace', C.replace, 'Mod+Alt+F'], ['find-all', 'list-magnifying-glass', 'Find all', C.findAll], '|',
  ['fold-all', 'arrows-in-line-vertical', 'Fold all', C.foldAll], ['unfold-all', 'arrows-out-line-vertical', 'Unfold all', C.unfoldAll], ['comment', 'hash', 'Toggle comment', C.comment, 'Mod+/'], '|',
  ['validate', 'shield-check', 'Validate', C.validate, 'Alt+V'], ['format', 'magic-wand', 'Format document', C.format, 'Shift+Alt+F'], ['sort', 'sort-ascending', 'Sort keys', C.sortKeys], ['json', 'brackets-curly', 'Convert to JSON', C.toJSON], ['schema', 'list-checks', 'Load JSON Schema', C.loadSchema], '|',
  ['wrap', 'text-align-left', 'Word wrap', C.wrap, 'Alt+Z'], ['whitespace', 'paragraph', 'Show whitespace', C.whitespace], ['ruler', 'ruler', 'Ruler and guides', C.ruler], ['outline', 'tree-structure', 'Outline', C.toggleSide], ['panel', 'rows', 'Problems and results', C.toggleBottom], ['theme', 'moon', 'Light or dark theme', () => C.theme()]];
const tools = {};
function buildToolbar() {
  $('#toolbar').append(...TOOLS.map((x) => {
    if (x === '|') return h('span', { class: 'tsep' });
    const [id, ic, label, run, key] = x;
    return (tools[id] = h('button', { class: 'tbtn', 'data-tool': id, title: label + (key ? ' (' + keyLabel(key) + ')' : ''), 'aria-label': label, onclick: () => { view.focus(); run(); } }, icon(ic)));
  }));
}
function updateTools() {
  if (!view || !tools.undo) return;
  tools.undo.disabled = !undoDepth(view.state); tools.redo.disabled = !redoDepth(view.state);
  tools.wrap.classList.toggle('on', S.set.wrap); tools.whitespace.classList.toggle('on', S.set.whitespace); tools.ruler.classList.toggle('on', S.set.ruler);
  tools.outline.classList.toggle('on', S.set.side); tools.panel.classList.toggle('on', S.set.bottom);
  tools.schema.classList.toggle('on', !!(S.active && S.active.schema));
  tools.theme.replaceChildren(icon(S.set.theme === 'dark' ? 'sun' : 'moon'));
}
const SHORTCUTS = {
  'Mod+KeyS': C.save, 'Mod+Shift+KeyS': C.saveAs, 'Mod+KeyO': C.open, 'Alt+KeyN': C.new, 'Alt+KeyW': C.close,
  'Mod+KeyF': C.find, 'Mod+Alt+KeyF': C.replace, 'F3': C.findNext, 'Shift+F3': C.findPrev,
  [isMac ? 'Mod+KeyG' : 'F3']: C.findNext, [isMac ? 'Mod+Shift+KeyG' : 'Shift+F3']: C.findPrev, [isMac ? 'Ctrl+KeyG' : 'Mod+KeyG']: C.gotoLine,
  'F12': C.gotoAnchor, 'F8': C.nextProblem, 'Alt+KeyV': C.validate, 'Shift+Alt+KeyF': C.format, 'Alt+KeyZ': C.wrap,
  'Alt+Equal': () => C.zoom(1), 'Alt+Minus': () => C.zoom(-1), 'Alt+Digit0': () => C.zoom(0)
};
if (!isMac) SHORTCUTS['Mod+KeyH'] = C.replace;
function onKey(e) {
  if (modalOpen()) return;
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const k = (mod ? 'Mod+' : '') + (isMac && e.ctrlKey ? 'Ctrl+' : '') + (e.shiftKey ? 'Shift+' : '') + (e.altKey ? 'Alt+' : '') + e.code;
  const run = SHORTCUTS[k];
  if (!run) return;
  e.preventDefault(); e.stopPropagation();
  run();
}

/* ---------- splitters and file drops ---------- */
function splitter(el, vertical) {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault(); el.setPointerCapture(e.pointerId); el.classList.add('drag');
    const move = (ev) => {
      if (vertical) S.set.sideW = Math.max(140, Math.min(innerWidth * 0.6, ev.clientX)); else S.set.bottomH = Math.max(70, Math.min(innerHeight * 0.7, $('#center').getBoundingClientRect().bottom - ev.clientY));
      $('#side').style.width = S.set.sideW + 'px'; $('#bottom').style.height = S.set.bottomH + 'px'; view.requestMeasure();
    };
    const up = () => { el.classList.remove('drag'); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); saveSettings(); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
  });
}
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');

/* ---------- start ---------- */
async function start() {
  buildMenus(); buildToolbar(); buildStatus();
  $('#bottom-close').append(icon('x'));
  $('#bottom-close').addEventListener('click', () => C.toggleBottom());
  for (const b of document.querySelectorAll('.btab')) b.addEventListener('click', () => { S.set.bottomTab = b.dataset.btab; applySettings(); if (S.set.bottomTab === 'results') renderResults(); });
  $('#outline-filter').addEventListener('input', renderOutline);
  splitter($('#split-side'), true); splitter($('#split-bottom'), false);
  let first = null;
  try { first = await restoreSession(); } catch (e) { S.tabs = []; }
  if (!first) first = makeTab({ name: untitledName() });
  view = new EditorView({ state: first.state, parent: $('#editor') });
  activate(first);
  renderResults();
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); document.body.classList.add('dragging-file'); } }, true);
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging-file'); }, true);
  window.addEventListener('drop', (e) => { document.body.classList.remove('dragging-file'); if (hasFiles(e)) { e.preventDefault(); e.stopPropagation(); dropFiles(e.dataTransfer); } }, true);
  window.addEventListener('beforeunload', (e) => { saveSession(); if (!S.sessionOk && S.tabs.some(isDirty)) { e.preventDefault(); e.returnValue = ''; } });
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveSession(); });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => view.requestMeasure());
  window.yamlStudio = { version: __VERSION__, get view() { return view; }, state: S, commands: C, guides: G };
}
start();
