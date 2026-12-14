// YAML work that does not touch the page: parse, validate, outline, path at a position, format and convert.
// Kept apart from the interface so test/tools.test.mjs can run it in Node.
import { parseAllDocuments, visit, isMap, isSeq, isScalar, isAlias, isPair, isCollection, stringify } from 'yaml';
import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';

const AMBIGUOUS = /^(yes|no|on|off)$/i;   // booleans to a YAML 1.1 parser, plain strings to a YAML 1.2 one
const MAX_STYLE_HINTS = 200;

export function parse(text, o = {}) {
  const docs = parseAllDocuments(text, { version: o.version || '1.2', uniqueKeys: true, merge: true, prettyErrors: false, strict: true });
  return Array.isArray(docs) ? docs.filter((d) => d && d.errors) : [];
}

export const keyStr = (k) => (k == null ? 'null' : isScalar(k) ? (typeof k.value === 'symbol' ? k.source || '<<' : String(k.value)) : String(k));

export function formatPath(path) {
  let s = '';
  for (const p of path) s += typeof p === 'number' ? '[' + p + ']' : /^[A-Za-z_][\w-]*$/.test(p) ? (s ? '.' : '') + p : '[' + JSON.stringify(p) + ']';
  return s;
}

/* The schema is compiled once per load; draft 2019-09 and 2020-12 go to Ajv's 2020 build, everything else to draft-07 rules. */
export function compileSchema(schema) {
  if (!schema || typeof schema !== 'object') throw new Error('A JSON Schema must be an object');
  const s = JSON.parse(JSON.stringify(schema));
  const id = String(s.$schema || '');
  delete s.$schema;
  const A = /2020-12|2019-09/.test(id) ? Ajv2020 : Ajv;
  return new A({ allErrors: true, strict: false, validateFormats: false, logger: false }).compile(s);
}

/* Follows a path of keys and indexes as far as it goes and returns the last node (and its key) that was found. */
function locate(doc, path) {
  let node = doc.contents, key = null;
  for (const seg of path) {
    if (isAlias(node)) node = node.resolve(doc);
    if (isMap(node)) {
      const p = node.items.find((x) => keyStr(x.key) === String(seg));
      if (!p) break;
      key = p.key; node = p.value;
    } else if (isSeq(node)) {
      const it = node.items[+seg];
      if (it === undefined) break;
      key = null; node = it;
    } else break;
  }
  return { node, key };
}

function schemaProblems(doc, validate, text, add) {
  let value;
  try { value = doc.toJS({ maxAliasCount: 1000 }); } catch (e) { return; }
  if (validate(value)) return;
  const seen = new Set();
  for (const e of (validate.errors || []).slice(0, 300)) {
    if (e.keyword === 'if') continue;   // the failing branch reports its own errors
    const path = e.instancePath.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    let { node, key } = locate(doc, path);
    let msg = e.message || 'is not valid';
    const extra = e.params && (e.params.additionalProperty ?? e.params.unevaluatedProperty);
    if (extra !== undefined) {
      const sub = locate(doc, [...path, extra]);
      if (sub.key) { node = sub.key; key = null; }
      msg = 'property "' + extra + '" is not allowed';
    } else if (e.keyword === 'enum' && e.params.allowedValues) msg += ': ' + e.params.allowedValues.map((v) => JSON.stringify(v)).join(', ');
    else if (e.keyword === 'const') msg += ': ' + JSON.stringify(e.params.allowedValue);
    const target = (isCollection(node) || !node || !node.range) && key && key.range ? key : node;
    let from = 0, to = 0;
    if (target && target.range) {
      from = target.range[0]; to = target.range[1];
      if (isCollection(target)) { const nl = text.indexOf('\n', from); to = Math.min(to, nl < 0 ? text.length : nl); }
    } else if (doc.range) { from = doc.range[0]; to = from; }
    const message = (formatPath(path.map((p) => (/^\d+$/.test(p) ? +p : p))) || 'root') + ': ' + msg;
    const id = from + ':' + to + ':' + message;
    if (seen.has(id)) continue;
    seen.add(id);
    add(from, to, 'error', message, 'schema');
  }
}

/* One pass over the text: syntax errors and warnings from the parser, then schema errors, then optional style hints.
   Every problem is { from, to, severity, message, source } with offsets into the text as given. */
export function analyse(text, o = {}) {
  const diagnostics = [];
  const clamp = (n) => Math.max(0, Math.min(text.length, n | 0));
  const add = (from, to, severity, message, source) => { from = clamp(from); diagnostics.push({ from, to: Math.max(from, clamp(to)), severity, message, source }); };
  const clean = (m) => String(m).replace(/ at line \d+, column \d+:?[\s\S]*$/, '').trim();
  let docs = [];
  try { docs = parse(text, o); } catch (e) { add(0, 0, 'error', String(e.message || e), 'syntax'); return { docs: [], diagnostics, anchors: 0 }; }
  let anchorCount = 0;
  for (const doc of docs) {
    for (const e of doc.errors) add(e.pos[0], e.pos[1], 'error', clean(e.message), 'syntax');
    for (const w of doc.warnings) add(w.pos[0], w.pos[1], 'warning', clean(w.message), 'syntax');
    const anchors = new Map(), used = new Set();
    visit(doc, (key, node) => {
      if (isAlias(node)) {
        // The parser only notices a missing anchor when the value is read, so it is checked here.
        if (!anchors.has(node.source) && node.range) add(node.range[0], node.range[1], 'error', 'Alias *' + node.source + ' has no anchor &' + node.source + ' before it', 'syntax');
        used.add(node.source);
        return;
      }
      if (node && node.anchor && node.range) anchors.set(node.anchor, node.range[0]);
      if (o.hints && (o.version || '1.2') === '1.2' && isScalar(node) && node.type === 'PLAIN' && typeof node.value === 'string' && node.range && AMBIGUOUS.test(node.value))
        add(node.range[0], node.range[1], 'info', '"' + node.value + '" is a string in YAML 1.2 but a boolean to YAML 1.1 parsers; quote it to be unambiguous', 'style');
    });
    anchorCount += anchors.size;
    if (o.hints) for (const [name, at] of anchors) if (!used.has(name)) {
      const i = text.lastIndexOf('&' + name, at);
      const from = i >= 0 ? i : at;
      add(from, from + name.length + 1, 'info', 'Anchor &' + name + ' is never used', 'style');
    }
    if (o.schema && !doc.errors.length) schemaProblems(doc, o.schema, text, add);
  }
  if (o.hints) {
    const re = /[ \t]+$/gm; let m, n = 0;
    while ((m = re.exec(text)) && n++ < MAX_STYLE_HINTS) { if (!m[0].length) { re.lastIndex++; continue; } add(m.index, m.index + m[0].length, 'info', 'Trailing whitespace', 'style'); }
  }
  diagnostics.sort((a, b) => a.from - b.from || a.to - b.to);
  return { docs, diagnostics, anchors: anchorCount };
}

/* The path of keys and indexes down to the node that holds a position, for example ["spec", "containers", 0, "image"]. */
export function pathAt(docs, pos) {
  if (!docs.length) return null;
  let di = docs.findIndex((d) => d.range && pos < d.range[2]);
  if (di < 0) di = docs.length - 1;
  const path = [];
  let node = docs[di].contents;
  for (;;) {
    if (isAlias(node) || !node || !node.range || pos > node.range[2]) break;
    if (isMap(node)) {
      let hit = null;
      for (const p of node.items) { const s = p.key && p.key.range ? p.key.range[0] : null; if (s != null && s <= pos) hit = p; }
      if (!hit) break;
      path.push(keyStr(hit.key)); node = hit.value;
    } else if (isSeq(node)) {
      let hit = -1;
      node.items.forEach((it, i) => { const s = it && it.range ? it.range[0] : it && it.key && it.key.range ? it.key.range[0] : null; if (s != null && s <= pos) hit = i; });
      if (hit < 0) break;
      path.push(hit); node = isPair(node.items[hit]) ? node.items[hit].value : node.items[hit];
    } else break;
  }
  return { doc: di, path };
}

export const outlineId = (doc, path) => 'd' + doc + path.map((p) => '/' + p).join('');

/* Flat rows for the outline panel: { id, depth, label, value, kind, from, kids }. */
export function outline(docs, max = 5000) {
  const rows = [];
  const kindOf = (n) => (isMap(n) ? 'map' : isSeq(n) ? 'seq' : isAlias(n) ? 'alias' : 'scalar');
  const short = (n) => (n == null ? 'null' : isScalar(n) ? String(n.value === null ? 'null' : n.value).slice(0, 80).replace(/\s*\n\s*/g, ' ') : isAlias(n) ? '*' + n.source : '');
  const preview = (n) => {
    if (isMap(n)) { const p = n.items.find((x) => isScalar(x.value)); return p ? keyStr(p.key) + ': ' + short(p.value) : '{' + n.items.length + '}'; }
    if (isSeq(n)) return '[' + n.items.length + ']';
    return short(n);
  };
  const walk = (node, depth, label, from, id) => {
    if (rows.length >= max) return;
    const kids = isCollection(node) && node.items.length > 0;
    rows.push({ id, depth, label, value: preview(node), kind: kindOf(node), from, kids });
    children(node, depth + 1, from, id);
  };
  const children = (node, depth, from, id) => {
    if (isMap(node)) for (const p of node.items) { const k = keyStr(p.key); walk(p.value, depth, k, p.key && p.key.range ? p.key.range[0] : from, id + '/' + k); }
    else if (isSeq(node)) node.items.forEach((it, i) => { const v = isPair(it) ? it.value : it; walk(v, depth, '[' + i + ']', it && it.range ? it.range[0] : v && v.range ? v.range[0] : from, id + '/' + i); });
  };
  docs.forEach((d, i) => {
    const from = d.contents && d.contents.range ? d.contents.range[0] : d.range ? d.range[0] : 0;
    if (docs.length === 1 && isCollection(d.contents)) children(d.contents, 0, from, 'd0');
    else walk(d.contents, 0, 'Document ' + (i + 1), from, 'd' + i);
  });
  return rows;
}

function cleanDocs(text, o) {
  const docs = parse(text, o);
  const bad = docs.reduce((n, d) => n + d.errors.length, 0);
  if (bad) throw new Error('Fix the ' + bad + ' syntax error' + (bad > 1 ? 's' : '') + ' first');
  return docs;
}

/* Re-writes the text with even indentation, keeping comments, anchors and document markers. */
export function format(text, o = {}) {
  const docs = cleanDocs(text, o);
  if (o.sortKeys) for (const d of docs) visit(d, { Map(_, m) { m.items.sort((a, b) => keyStr(a.key).localeCompare(keyStr(b.key))); } });
  docs.forEach((d, i) => { if (i > 0) d.directives.docStart = true; });
  return docs.map((d) => d.toString({ indent: o.indent || 2, lineWidth: 0 })).join('');
}

export function toJSON(text, o = {}) {
  const values = cleanDocs(text, o).map((d) => d.toJS());
  return JSON.stringify(values.length === 1 ? values[0] : values, null, o.indent || 2) + '\n';
}

/* JSON is YAML, so this also turns flow-style YAML into block style. Comments are not kept. */
export function toBlockYAML(text, o = {}) {
  return cleanDocs(text, o).map((d) => stringify(d.toJS(), { indent: o.indent || 2, lineWidth: 0 })).join('---\n');
}

export function detectIndent(text) {
  let best = 0, n = 0;
  for (const line of text.split('\n')) {
    if (++n > 2000) break;
    const m = /^( +)[^\s#]/.exec(line);
    if (m && (!best || m[1].length < best)) best = m[1].length;
  }
  return best >= 2 && best <= 8 ? best : 2;
}
