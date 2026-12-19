// Bundle only application modules here. Wrangler resolves dependencies and
// platform imports, and preserves the exported Durable Object binding names.
import { build } from 'esbuild';
import { parseAst } from 'vite';
import MagicString from 'magic-string';
import remapping from '@jridgewell/remapping';
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

// Share long strings (especially SQL) after tree shaking. The table contains
// JSON data only. No generated code is evaluated at Worker startup.
export function packStrings(source) {
  const edited = new MagicString(source);
  const strings = new Map();
  const ref = value => {
    if (!strings.has(value)) strings.set(value, strings.size);
    return '__cmsStrings[' + strings.get(value) + ']';
  };
  function visit(node, parent) {
    if (!node || typeof node !== 'object') return;
    // Tagged templates expose raw text and the number of substitutions.
    if (node.type === 'TaggedTemplateExpression' || node.type?.startsWith('Import')) return;
    if (node.type === 'Identifier' && ['__cmsStrings', '__inflate', '__Buffer'].includes(node.name)) {
      throw new Error('Reserved string table identifier: ' + node.name);
    }
    if (node.type === 'Literal' && typeof node.value === 'string' && node.value.length >= 18
        && !parent.directive && parent.key !== node && parent.source !== node && parent.type !== 'ExportSpecifier') {
      edited.overwrite(node.start, node.end, ' ' + ref(node.value) + ' ');
    }
    if (node.type === 'TemplateElement' && node.value.cooked.length >= 18) {
      edited.overwrite(node.start, node.end, '${' + ref(node.value.cooked) + '}');
    }
    for (const child of Object.values(node)) visit(child, node);
  }
  visit(parseAst(source));
  const data = deflateRawSync(JSON.stringify([...strings.keys()]), { level: 9 }).toString('base64');
  return edited.prepend(`import {inflateRawSync as __inflate} from 'node:zlib';
import {Buffer as __Buffer} from 'node:buffer';
const __cmsStrings = JSON.parse(__inflate(__Buffer.from('${data}', 'base64')).toString());
`);
}

async function buildWorker() {
  const outfile = 'dist/compact/index.js';
  const { outputFiles, metafile } = await build({
    entryPoints: ['src/index.ts'], outfile, bundle: true, format: 'esm', target: 'es2022',
    packages: 'external', minify: true, sourcemap: 'external', metafile: true, write: false,
  });
  const code = outputFiles.find(file => file.path.endsWith('.js')).text;
  const original = outputFiles.find(file => file.path.endsWith('.map')).text;
  const packed = packStrings(code);
  const map = remapping([packed.generateMap({ source: 'index.js', hires: true }), JSON.parse(original)], () => null);
  mkdirSync('dist/compact', { recursive: true });
  writeFileSync(outfile + '.map', map.toString());
  writeFileSync('dist/compact/inputs.json', JSON.stringify(metafile.outputs[outfile].inputs));
  writeFileSync(outfile, packed.toString() + '\n//# sourceMappingURL=index.js.map\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildWorker();
