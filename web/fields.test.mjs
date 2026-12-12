import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({ entryPoints: ['src/fields.ts'], bundle: true, format: 'esm', write: false });
const { fromFields, schemaFields, toFields } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));

test('fields round-trip JSON text with exact numbers', () => {
  const text = '{"title":"Fix","n":12345678901234567890,"done":false,"tags":["a"],"nil":null}';
  const fields = toFields(text);
  assert.deepEqual(fields, [
    { key: 'title', value: 'Fix', json: false },
    { key: 'n', value: '12345678901234567890', json: true },
    { key: 'done', value: 'false', json: true },
    { key: 'tags', value: '["a"]', json: true },
    { key: 'nil', value: 'null', json: true },
  ]);
  assert.equal(fromFields(fields), '{\n  "title": "Fix",\n  "n": 12345678901234567890,\n  "done": false,\n  "tags": ["a"],\n  "nil": null\n}');
});

test('text values stay strings and blank rows are skipped', () => {
  assert.equal(fromFields([{ key: 'n', value: '42', json: false }, { key: '', value: '', json: false }]), '{\n  "n": "42"\n}');
  assert.equal(fromFields([]), '{}');
});

test('fields reject invalid JSON values and repeated names', () => {
  assert.throws(() => fromFields([{ key: 'n', value: 'forty', json: true }]), /valid JSON for n/);
  assert.throws(() => fromFields([{ key: 'a', value: '1', json: false }, { key: 'a', value: '2', json: false }]), /once: a/);
  assert.throws(() => toFields('[1]'), /JSON object/);
});

test('schema fields list required properties first and keep typed values', () => {
  const definition = {
    required: ['kind', 'title'],
    properties: { steps: { type: 'array' }, kind: { const: 'work' }, title: { type: 'string' }, schema: { const: 'x' } },
  };
  assert.deepEqual(schemaFields('board/bug@1', definition, [{ key: 'title', value: 'Crash', json: false }, { key: 'extra', value: '1', json: true }]), [
    { key: 'schema', value: 'board/bug@1', json: false },
    { key: 'kind', value: 'work', json: false },
    { key: 'title', value: 'Crash', json: false },
    { key: 'steps', value: '', json: true },
    { key: 'extra', value: '1', json: true },
  ]);
});
