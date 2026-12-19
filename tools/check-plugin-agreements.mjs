// Offline W10 check. Keep both inputs and the result in restricted storage.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const present = value => typeof value === 'string' && value.trim().length > 0;

export function checkPluginAgreements(snapshot, review) {
  if (!present(snapshot?.deployment) || snapshot.deployment !== review?.deployment ||
      !Array.isArray(snapshot.plugins) || !Array.isArray(review.plugins)) {
    throw new Error('Expected two plugin lists for the same named deployment');
  }
  const errors = [];
  const registrations = new Map();
  for (const [index, row] of snapshot.plugins.entries()) {
    if (!present(row?.uuid) || !present(row.url) || registrations.has(row.uuid)) {
      throw new Error(`Invalid or duplicate registration at row ${index + 1}`);
    }
    registrations.set(row.uuid, row.url);
  }
  for (const [index, row] of review.plugins.entries()) {
    const prefix = `Review row ${index + 1}`;
    if (!present(row?.uuid) || !registrations.has(row.uuid)) {
      errors.push(`${prefix} is unknown or duplicated`);
      continue;
    }
    if (registrations.get(row.uuid) !== row.url) errors.push(`${prefix} has a changed destination`);
    registrations.delete(row.uuid);
    if (!present(row.operator) || !present(row.ownershipRef)) errors.push(`${prefix} needs operator and ownership evidence`);
    if (row.party === 'third-party') {
      if (!present(row.agreementRef)) errors.push(`${prefix} needs an agreement reference`);
    } else if (row.party !== 'in-house') {
      errors.push(`${prefix} needs a party classification`);
    }
  }
  if (registrations.size) errors.push(`${registrations.size} registration(s) without review`);
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const inputs = process.argv.slice(2);
    if (inputs.length !== 2) throw new Error();
    const errors = checkPluginAgreements(...inputs.map(file => JSON.parse(readFileSync(file, 'utf8'))));
    for (const error of errors) console.error(error);
    if (errors.length) process.exitCode = 1;
    else console.log('Plugin review matches the supplied registrations. Verify the evidence independently.');
  } catch {
    // JSON parser and filesystem errors can expose input data or paths.
    console.error('Check the snapshot and review files, deployment names and unique registration IDs.');
    process.exitCode = 1;
  }
}
