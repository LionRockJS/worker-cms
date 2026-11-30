// Copy the self-hosted CMS's D1 databases out of the data volume while the CMS
// keeps running. Each database is a SQLite file in WAL mode; VACUUM INTO on a
// read-only connection writes a consistent single-file copy that any SQLite
// tool can open. Run it in a throwaway container from the CMS image:
//
//   docker run --rm -u "$(id -u):$(id -g)" \
//     -v worker-cms_cms-state:/data -v "$PWD":/out -v ~/worker-cms/docker:/tools:ro \
//     --entrypoint node ghcr.io/lionrockjs/0xcms:development /tools/d1-snapshot.mjs
//
// Writes cms.sqlite (DB) and cms-published.sqlite (PUBLISHED_DB) to /out, and
// the audit archive's sealed segments (AUDIT_BUCKET_NAME) to /out/audit/...
// under their R2 keys. Those segments are the only copy of audit events the
// sweep has pruned from D1, so the snapshot has to carry them too.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = '/data/v3/d1/miniflare-D1DatabaseObject';
const files = readdirSync(dir).filter((file) => /^[0-9a-f]{64}\.sqlite$/.test(file));
if (!files.length) throw new Error(`No D1 databases in ${dir}; is the data volume mounted at /data?`);

for (const file of files) {
  const db = new DatabaseSync(`${dir}/${file}`, { readOnly: true });
  const hasUsers = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  const out = `/out/${hasUsers ? 'cms' : 'cms-published'}.sqlite`;
  if (existsSync(out)) rmSync(out);
  db.prepare('VACUUM INTO ?').run(out);
  db.close();
  console.log(`${out.slice('/out/'.length)} <- ${file.slice(0, 12)}…`);
}

// Local R2 keeps each bucket's index in miniflare-R2BucketObject/<id>.sqlite
// and its object bodies in <bucket name>/blobs/<blob id>. Segment bodies are
// immutable once written, so a plain copy is consistent.
const r2 = '/data/v3/r2';
const index = `${r2}/miniflare-R2BucketObject`;
const SEGMENT_KEY = /^audit\/dt=\d{4}-\d{2}-\d{2}\/seg-\d{12}-\d{12}\.ndjson\.gz$/;
const blobDirs = existsSync(r2)
  ? readdirSync(r2, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(`${r2}/${entry.name}/blobs`))
    .map((entry) => `${r2}/${entry.name}/blobs`)
  : [];
let segments = 0;
for (const file of existsSync(index) ? readdirSync(index).filter((name) => /^[0-9a-f]{64}\.sqlite$/.test(name)) : []) {
  const db = new DatabaseSync(`${index}/${file}`, { readOnly: true });
  const rows = db.prepare("SELECT key, blob_id FROM _mf_objects WHERE key LIKE 'audit/%'").all();
  db.close();
  for (const { key, blob_id: blobId } of rows) {
    if (!SEGMENT_KEY.test(key)) continue;
    const source = blobId && blobDirs.map((dir) => `${dir}/${blobId}`).find((path) => existsSync(path));
    if (!source) throw new Error(`Audit segment ${key} has no blob on disk.`);
    const out = `/out/${key}`;
    mkdirSync(dirname(out), { recursive: true });
    copyFileSync(source, out);
    segments += 1;
  }
}
if (segments) console.log(`audit/ <- ${segments} archived segment(s)`);
