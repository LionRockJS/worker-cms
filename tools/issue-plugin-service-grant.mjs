// Offline provisioning. The operator reviews the policy and installs the
// separate files in the appropriate secret stores. Never print a live token.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [source, directory] = process.argv.slice(2);
if (!source || !directory) throw new Error('Expected a policy file and a new private output directory');
const { tenant, plugin, registration, job, expires, actions, types, records, wholeTypes, prefixes, credits, reveal, destination } = JSON.parse(readFileSync(source, 'utf8'));
const list = value => Array.isArray(value) && value.length > 0 && new Set(value).size === value.length
  && value.every(item => typeof item === 'string' && item.trim() === item && item && item !== '*');
const name = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
if (typeof tenant !== 'string' || !tenant.startsWith('https://') || new URL(tenant).origin !== tenant ||
    !name(plugin) || typeof registration !== 'string' || !registration.trim() ||
    typeof job !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(job) ||
    !Number.isSafeInteger(expires) || expires <= Math.floor(Date.now()/1000) ||
    !list(actions) || actions.some(action => !['page-read','page-create','page-update','page-delete','page-publish',
      'place-hold','file-upload','file-delete','usage-report'].includes(action))) {
  throw new Error('Invalid tenant, registration, job, expiry or actions');
}
const pages = actions.filter(a => a.startsWith('page-') || a === 'place-hold');
if (pages.length && !list(types)) throw new Error('Provide explicit page types');
if (wholeTypes !== undefined && (!list(wholeTypes) || wholeTypes.some(type => !types?.includes(type)))) {
  throw new Error('List only types from "types" in "wholeTypes"');
}
if (pages.some(a => a !== 'page-create') && !list(records) && !list(wholeTypes)) {
  throw new Error('Provide page UUIDs, or name the types whose every page the job may touch in "wholeTypes"');
}
if (actions.includes('page-read') ? !list(reveal) || reveal.some(type => !types.includes(type)) ||
    typeof destination !== 'string' || !destination.trim() : reveal !== undefined || destination !== undefined) {
  throw new Error('Use "page-read" with the types to disclose in "reveal" and where their values go in "destination"');
}
if (actions.includes('usage-report') && !list(credits)) throw new Error('Provide the recurring credit keys to report');
if (actions.some(a => a.startsWith('file-')) && (!list(prefixes) ||
    prefixes.some(p => !p.endsWith('/') || p.startsWith('/') || p.includes('\\') || p.includes('//') || /(^|\/)\.{1,2}\//.test(p)))) {
  throw new Error('Provide directory prefixes including a trailing slash');
}
const token = randomBytes(32).toString('base64url');
const grant = { tenant, registration, plugin, job, expires, actions, types, records, wholeTypes, prefixes, credits, reveal, destination,
  sha256: createHash('sha256').update(token).digest('hex') };
mkdirSync(directory, { mode: 0o700 });
const options = { mode: 0o600, flag: 'wx' };
writeFileSync(join(directory, 'host.json'), JSON.stringify([grant], null, 2) + '\n', options);
writeFileSync(join(directory, 'plugin.token'), token, options);
