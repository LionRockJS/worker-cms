// Refresh with node tools/protocol-vectors.mjs --write [path-to-cms-protocol].
// CI uses the checked-in data, so a standalone checkout needs no network.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = resolve(process.argv[3] ?? resolve(root, '../cms-protocol'));
const git = (...args) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
const revision = git('rev-parse', 'HEAD');
const sections = {
  core: ['blueprint','seeded','merges'],
  features: ['uploads','serving','search','locales','catalog','payments','recurring','files','settings','archive'],
  publish: ['reductions','windows','writing','submission'],
};
const markers = {
  seeded: '_type', merges: 'stored', uploads: 'bytes', serving: 'attachment', search: 'queries',
  locales: 'accept_language', catalog: 'plugin_files', payments: 'wallets', recurring: 'billing',
  files: 'accepted', settings: 'sections', archive: 'rolling_hash', reductions: 'lect',
  windows: 'now', writing: 'snapshot', submission: 'draft',
};
const vectors = {};
for (const [name, keys] of Object.entries(sections)) {
  const file = 'en/cms-' + name + '-protocol.md';
  const text = git('show', revision + ':' + file);
  const appendix = /^## Appendix A: test vectors\r?\n([\s\S]*?)^## Appendix B:/m.exec(text)?.[1];
  const blocks = Array.from(appendix?.matchAll(/^```json\r?\n([\s\S]*?)^```/gm) ?? [], m => JSON.parse(m[1]));
  if (blocks.length !== keys.length) throw new Error(file + ' changed shape. Review the Appendix A mapping.');
  for (const [index, key] of keys.entries()) {
    const block = blocks[index];
    const sample = Array.isArray(block) ? block[0] : block;
    if (key === 'blueprint' ? !Array.isArray(block) || typeof sample !== 'string' : !Object.hasOwn(sample ?? {}, markers[key])) {
      throw new Error(file + ' has an unexpected ' + key + ' vector. Review the Appendix A mapping.');
    }
  }
  vectors[name] = Object.fromEntries(keys.map((key, index) => [key, blocks[index]]));
}
const output = resolve(root, 'test/vectors/protocol.json');
const json = JSON.stringify({ revision, ...vectors }, null, 2) + '\n';
if (process.argv[2] === '--write') writeFileSync(output, json);
else if (readFileSync(output, 'utf8') !== json) throw new Error('Protocol vectors differ from ' + revision);
