import assert from 'node:assert/strict';
import test from 'node:test';
import { packStrings } from './build-worker.mjs';

test('packed literals preserve SQL, interpolation order, raw tags and property names', async () => {
  const source = [
    '"use a long test directive";',
    'const log = []; const value = n => (log.push(n), n);',
    'const sql = `SELECT * FROM example WHERE a = ${value(1)} AND b = ${value(2)} ORDER BY created_at DESC`;',
    'const raw = String.raw`preserve the original \\n spelling of tagged templates`;',
    'const label = "a repeated Unicode string 💡";',
    'export default { "this property name stays literal": label, sql, raw, log,',
    '  repeated: "a repeated Unicode string 💡", escaped: "a long literal with \\n newlines and \\u0000" };',
  ].join('\n');
  const load = async code => (await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).default;
  const packed = packStrings(source).toString();
  assert.ok(!packed.includes('SELECT * FROM') && !packed.includes('a repeated Unicode'));
  assert.ok(packed.includes('"use a long test directive"'));
  assert.deepEqual(await load(packed), await load(source));
});
