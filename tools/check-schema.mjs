// ============================================================
// Schema check for a site's D1 databases.
//
// Schema changes go into the baseline only (README "Schema changes"), so
// `wrangler d1 migrations apply` cannot bring a database created before a
// change up to date, and the code fails closed (sign-in included) on whatever
// is missing. This reads each database's schema with one read-only query on
// sqlite_master, replays those definitions into a local SQLite database and
// compares that with a fresh install of this clone's baseline.
//
// Usage:
//   npm run check:schema -- -c <wrangler config>      (remote; the config is required)
//   npm run check:schema -- [-c <wrangler config>] --local
//   node tools/check-schema.mjs --file <schema.sql> [--db private|published]
// --file checks a schema dump instead, e.g. `wrangler d1 export --no-data`.
// Exit 1 when a table, column, index, view or trigger the code expects is
// missing or different. Objects only the database has, and the upgrade drill's
// KNOWN_DIFFERENCES, are reported, not fatal.
// A remote check names its target explicitly and is recorded in
// .audit/privileged-utilities.jsonl (tools/privileged-utility.mjs; A.8.18).
// ============================================================

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeTarget, resolveTarget, withUtilityRecord } from './privileged-utility.mjs';
import { DATABASES, KNOWN_DIFFERENCES, applyFile, compare, filesNow, freshDatabase, isNumbered, snapshot } from './check-upgrade-path.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const BINDINGS = { DB: 'private', PUBLISHED_DB: 'published' };
const SCHEMA_QUERY = `SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL
  AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> 'd1_migrations' ORDER BY rowid`;

function parseArgs(argv) {
  const args = { config: null, local: false, file: null, db: 'private' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-c' || argv[i] === '--config') args.config = argv[++i];
    else if (argv[i].startsWith('--config=')) args.config = argv[i].slice('--config='.length);
    else if (argv[i] === '--local') args.local = true;
    else if (argv[i] === '--file') args.file = argv[++i];
    else if (argv[i] === '--db') args.db = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (!(args.db in DATABASES)) throw new Error('--db must be private or published');
  if (!args.config && !args.file) {
    if (!args.local) throw new Error('No target given (A.8.18). Name the Worker config explicitly: npm run check:schema -- -c <wrangler config>');
    args.config = 'wrangler.toml';
  }
  return args;
}

/** The DB and PUBLISHED_DB entries of an uncommented [[d1_databases]] block. */
export function d1Databases(configText) {
  return configText.split(/^\s*\[\[d1_databases\]\]\s*$/m).slice(1).flatMap((block) => {
    const body = block.split(/^\s*\[/m)[0];
    const binding = body.match(/^\s*binding\s*=\s*"([^"]+)"/m)?.[1];
    const name = body.match(/^\s*database_name\s*=\s*"([^"]+)"/m)?.[1];
    return binding in BINDINGS && name ? [{ binding, name, kind: BINDINGS[binding] }] : [];
  });
}

/** Differences from a fresh install: `problems` break the code, `known` ones are
 *  accepted by the upgrade drill too, `extra` is only in the database. */
export function checkSchema(kind, schemaSql) {
  const deployed = freshDatabase();
  applyFile(deployed, 'deployed schema', schemaSql);
  const { dir } = DATABASES[kind];
  const fresh = freshDatabase();
  for (const name of filesNow(dir).filter(isNumbered)) {
    applyFile(fresh, `${dir}/${name}`, readFileSync(path.join(rootDir, dir, name), 'utf8'));
  }
  const { errors, warnings } = compare(snapshot(deployed), snapshot(fresh), 'in the database');
  const known = KNOWN_DIFFERENCES[kind];
  const isKnown = (error) => known.has(error.replace('in the database', 'after upgrade'));
  return {
    problems: errors.filter((error) => !error.includes('exists only') && !isKnown(error)),
    known: errors.filter(isKnown),
    extra: errors.filter((error) => error.includes('exists only')),
    warnings,
  };
}

function remoteSchema(args, database) {
  const output = execFileSync('npx', ['wrangler', 'd1', 'execute', database.binding, args.local ? '--local' : '--remote',
    '--json', '--command', SCHEMA_QUERY, '-c', args.config], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const rows = JSON.parse(output).flatMap((result) => result.results ?? []);
  return rows.map((row) => `${row.sql};`).join('\n');
}

function report(label, { problems, known, extra, warnings }) {
  console.log(`\n[${label}] ${problems.length ? `${problems.length} problem(s): the code needs what is missing` : 'matches this clone\'s baseline'}`);
  for (const problem of problems) console.log(`  MISSING/DIFFERENT ${problem}`);
  for (const difference of known) console.log(`  KNOWN ${difference}`);
  for (const item of extra) console.log(`  EXTRA ${item}`);
  for (const warning of warnings) console.log(`  REVIEW ${warning}`);
  return problems.length > 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  if (args.file) {
    process.exitCode = report(`${args.db} ${path.basename(args.file)}`, checkSchema(args.db, readFileSync(args.file, 'utf8'))) ? 1 : 0;
    return;
  }
  const configText = readFileSync(path.resolve(rootDir, args.config), 'utf8');
  const databases = path.extname(args.config) === '.json'
    ? (JSON.parse(configText).d1_databases ?? []).filter(({ binding }) => Object.hasOwn(BINDINGS, binding))
      .map(({ binding, database_name: name }) => ({ binding, name, kind: BINDINGS[binding] }))
    : d1Databases(configText);
  if (databases.some((database) => typeof database.name !== 'string' || !database.name.trim())) {
    throw new Error('Each schema check binding needs a database name');
  }
  if (!databases.some((database) => database.binding === 'DB')) throw new Error(`${args.config} declares no DB database`);
  console.log(`Schema check for ${args.config} (${args.local ? 'local' : 'remote'}, read-only)`);
  let failed = false;
  const checkAll = () => {
    for (const database of databases) {
      if (report(`${database.binding} ${database.name}`, checkSchema(database.kind, remoteSchema(args, database)))) failed = true;
    }
  };
  if (args.local) checkAll();
  else {
    const target = await resolveTarget(args.config);
    console.log(describeTarget(target));
    await withUtilityRecord({ tool: 'check-schema', action: 'read remote schema', target, args: argv }, checkAll);
  }
  if (failed) console.log('\nRecreate the database or add what is missing by hand before deploying (README "Schema changes").');
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
