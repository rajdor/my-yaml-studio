// Checks the YAML work that needs no browser: node test/tools.test.mjs
import assert from 'node:assert/strict';
import { analyse, compileSchema, pathAt, formatPath, outline, format, toJSON, toBlockYAML, detectIndent } from '../src/yaml-tools.mjs';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok - ' + name); };
const sev = (r, s) => r.diagnostics.filter((d) => d.severity === s);

t('valid YAML has no problems', () => { const r = analyse('a: 1\nb:\n  - x\n  - y\n', { hints: true }); assert.equal(r.diagnostics.length, 0); assert.equal(r.docs.length, 1); });
t('empty text is valid', () => assert.equal(analyse('', { hints: true }).diagnostics.length, 0));
t('syntax error is reported with a position', () => { const r = analyse('a: [1, 2\nb: 3\n'); assert.ok(sev(r, 'error').length); assert.ok(r.diagnostics[0].from >= 0); });
t('duplicate keys are errors', () => { const r = analyse('a: 1\na: 2\n'); assert.match(sev(r, 'error')[0].message, /unique/i); assert.equal(r.diagnostics[0].from, 5); });
t('tab indentation is an error', () => assert.ok(sev(analyse('a:\n\tb: 1\n'), 'error').length));
t('unknown alias is an error', () => assert.ok(sev(analyse('a: *nope\n'), 'error').length));
t('hints: unused anchor, ambiguous boolean, trailing space', () => {
  const r = analyse('a: &x 1\nb: yes\nc: 2  \n', { hints: true });
  const msgs = sev(r, 'info').map((d) => d.message).join('|');
  assert.match(msgs, /Anchor &x is never used/); assert.match(msgs, /"yes" is a string/); assert.match(msgs, /Trailing whitespace/);
  assert.equal(analyse('a: &x 1\nb: yes\nc: 2  \n', { hints: false }).diagnostics.length, 0);
});
t('YAML 1.1 reads yes as a boolean, so no hint', () => assert.equal(analyse('b: yes\n', { hints: true, version: '1.1' }).diagnostics.length, 0));
t('merge keys and used anchors are fine', () => assert.equal(analyse('d: &d {a: 1}\ne:\n  <<: *d\n  b: 2\n', { hints: true }).diagnostics.length, 0));
t('schema errors point at the right node', () => {
  const schema = compileSchema({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string' }, port: { type: 'integer', maximum: 100 }, mode: { enum: ['a', 'b'] } } });
  const text = 'port: 8080\nmode: c\nextra: 1\n';
  const r = analyse(text, { schema });
  const by = (re) => r.diagnostics.find((d) => re.test(d.message));
  assert.equal(text.slice(by(/port/).from, by(/port/).to), '8080');
  assert.equal(text.slice(by(/"extra" is not allowed/).from, by(/"extra"/).to), 'extra');
  assert.match(by(/mode/).message, /"a", "b"/);
  assert.ok(by(/required property 'name'/));
  assert.equal(analyse('name: x\nport: 5\n', { schema }).diagnostics.length, 0);
});
t('draft 2020-12 schema compiles', () => assert.equal(typeof compileSchema({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'array', prefixItems: [{ type: 'string' }] }), 'function'));
t('path at a position', () => {
  const text = 'spec:\n  containers:\n    - name: web\n      image: nginx\n---\nother: 1\n';
  const { docs } = analyse(text);
  const at = pathAt(docs, text.indexOf('nginx'));
  assert.equal(formatPath(at.path), 'spec.containers[0].image'); assert.equal(at.doc, 0);
  assert.equal(pathAt(docs, text.indexOf('other') + 2).doc, 1);
  assert.equal(formatPath(['a b', 0, 'c']), '["a b"][0].c');
});
t('outline rows', () => {
  const rows = outline(analyse('a: 1\nb:\n  - name: x\n  - y\n').docs);
  assert.deepEqual(rows.map((r) => r.depth + r.label), ['0a', '0b', '1[0]', '2name', '1[1]']);
  assert.equal(rows[2].value, 'name: x'); assert.equal(rows[1].kids, true);
  assert.equal(outline(analyse('a: 1\n---\nb: 2\n').docs)[0].label, 'Document 1');
});
t('format keeps comments, anchors and documents', () => {
  const out = format('# top\na:    1   # one\nb:\n    - x\n    - &k y\nc: *k\n---\nz: {q: 1}\n', { indent: 2 });
  assert.equal(out, '# top\na: 1 # one\nb:\n  - x\n  - &k y\nc: *k\n---\nz: { q: 1 }\n');
  assert.equal(format(out, { indent: 2 }), out);
  assert.throws(() => format('a: [1\n'), /syntax error/);
});
t('sort keys', () => assert.equal(format('b: 1\na:\n  z: 1\n  y: 2\n', { sortKeys: true }), 'a:\n  y: 2\n  z: 1\nb: 1\n'));
t('convert both ways', () => {
  assert.equal(toJSON('a: 1\nb: [x, y]\n'), '{\n  "a": 1,\n  "b": [\n    "x",\n    "y"\n  ]\n}\n');
  assert.equal(JSON.parse(toJSON('a: 1\n---\nb: 2\n')).length, 2);
  assert.equal(toBlockYAML('{"a": 1, "b": ["x", "y"]}'), 'a: 1\nb:\n  - x\n  - y\n');
});
t('indent detection', () => { assert.equal(detectIndent('a:\n    b: 1\n'), 4); assert.equal(detectIndent('a: 1\n'), 2); });
console.log(n + ' checks passed');
