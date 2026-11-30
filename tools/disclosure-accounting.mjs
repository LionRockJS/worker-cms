import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

function opaque(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function text(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value.trim();
}

function day(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function instant(value, label) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function privateMember(file, directory) {
  const stat = lstatSync(file);
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
    || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Use a private ledger directory and files owned by the current OS account');
  }
}

const schema = `
CREATE TABLE ledger (tenant TEXT NOT NULL);
CREATE TABLE disclosures (
  subject TEXT NOT NULL, reference TEXT NOT NULL, disclosed_on TEXT NOT NULL,
  record TEXT NOT NULL, PRIMARY KEY (subject, reference)
);
CREATE INDEX disclosure_dates ON disclosures(subject, disclosed_on, reference);
CREATE TABLE evidence (
  subject TEXT NOT NULL, source TEXT NOT NULL, source_id TEXT NOT NULL,
  reference TEXT NOT NULL, record TEXT NOT NULL,
  PRIMARY KEY (subject, source, source_id),
  FOREIGN KEY (subject, reference) REFERENCES disclosures(subject, reference)
);
CREATE TABLE requests (
  reference TEXT PRIMARY KEY, parameters TEXT NOT NULL, report TEXT NOT NULL,
  response TEXT
);
`;

export function openLedger(directory, tenant, initialize = false) {
  opaque(tenant, 'tenant');
  const file = path.join(directory, 'disclosures.sqlite');
  if (initialize) mkdirSync(directory, { mode: 0o700 });
  privateMember(directory, true);
  if (initialize) closeSync(openSync(file, 'wx', 0o600));
  privateMember(file, false);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (initialize) transaction(db, () => {
      db.exec(schema);
      db.prepare('INSERT INTO ledger VALUES (?)').run(tenant);
    });
    if (db.prepare('SELECT tenant FROM ledger').get()?.tenant !== tenant) throw new Error('Ledger tenant mismatch');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function requireTenant(db, input) {
  if (input.tenant !== db.prepare('SELECT tenant FROM ledger').get().tenant) throw new Error('Input tenant mismatch');
}

function confirmedEvidence(evidence, disclosedOn) {
  const { intent, outcome } = evidence;
  const details = (row) => typeof row?.detail === 'string' ? JSON.parse(row.detail) : row?.detail;
  const sent = details(intent);
  const returned = details(outcome);
  if (intent?.action !== 'publish.delivery-intent' || intent.outcome !== 'success'
    || outcome?.action !== 'publish.delivery-outcome' || outcome.outcome !== 'success'
    || sent?.phase !== 'intent' || returned?.phase !== 'outcome' || returned.result !== 'returned'
    || sent.delivery_id !== returned.delivery_id || intent.target_id !== returned.delivery_id || outcome.target_id !== returned.delivery_id
    || intent.event_id === outcome.event_id || !['page', 'tags'].includes(returned.operation) || sent.operation !== returned.operation
    || typeof returned.destination !== 'string' || !returned.destination.trim() || sent.destination !== returned.destination) {
    throw new Error('Evidence must contain matching publication intent and confirmed returned outcome');
  }
  const intentAt = instant(intent.occurred_at, 'intent timestamp');
  const returnedAt = instant(outcome.occurred_at, 'outcome timestamp');
  if (intentAt > returnedAt || disclosedOn > returnedAt.slice(0, 10)) throw new Error('Disclosure evidence dates disagree');
  return {
    source: 'publication', sourceId: opaque(returned.delivery_id, 'delivery ID'),
    intentEvent: opaque(intent.event_id, 'intent event ID'), outcomeEvent: opaque(outcome.event_id, 'outcome event ID'),
    destination: text(returned.destination, 'destination'),
  };
}

export function recordDisclosure(db, input) {
  requireTenant(db, input);
  const subject = opaque(input.subject, 'subject');
  const reference = opaque(input.reference, 'disclosure reference');
  const disclosedOn = day(input.disclosedOn, 'disclosure date');
  if (disclosedOn > new Date().toISOString().slice(0, 10)) throw new Error('Disclosure date is in the future');
  if (!['include', 'exclude'].includes(input.disposition)) throw new Error('An explicit privacy disposition is required');
  const record = JSON.stringify({
    disclosedOn, recipient: text(input.recipient, 'recipient'),
    address: input.address == null ? null : text(input.address, 'address'),
    description: text(input.description, 'description'), purpose: text(input.purpose, 'purpose'),
    disposition: input.disposition,
    exclusion: input.disposition === 'exclude' ? text(input.exclusion, 'exclusion rationale') : null,
  });
  const evidence = input.evidence?.source === 'publication' ? confirmedEvidence(input.evidence, disclosedOn)
    : input.evidence?.source === 'manual' ? { source: 'manual', sourceId: opaque(input.evidence.sourceId, 'manual disclosure ID') }
    : null;
  if (!evidence) throw new Error('Disclosure evidence source is required');
  const evidenceRecord = JSON.stringify({
    ...evidence, reviewRef: opaque(input.evidence.reviewRef, 'privacy review reference'),
  });

  transaction(db, () => {
    const prior = db.prepare('SELECT record FROM disclosures WHERE subject = ? AND reference = ?').get(subject, reference);
    if (prior && prior.record !== record) throw new Error('Disclosure reference has different details');
    const linked = db.prepare('SELECT reference, record FROM evidence WHERE subject = ? AND source = ? AND source_id = ?')
      .get(subject, evidence.source, evidence.sourceId);
    if (linked && (linked.reference !== reference || linked.record !== evidenceRecord)) {
      throw new Error('Disclosure evidence was already recorded with a different reference or review');
    }
    if (!prior) db.prepare('INSERT INTO disclosures VALUES (?, ?, ?, ?)').run(subject, reference, disclosedOn, record);
    if (!linked) db.prepare('INSERT INTO evidence VALUES (?, ?, ?, ?, ?)')
      .run(subject, evidence.source, evidence.sourceId, reference, evidenceRecord);
  });
}

export function prepareAccounting(db, input) {
  requireTenant(db, input);
  const reference = opaque(input.reference, 'request reference');
  const subject = opaque(input.subject, 'subject');
  const from = day(input.from, 'start date');
  const through = day(input.through, 'end date');
  const receivedAt = instant(input.receivedAt, 'request receipt timestamp');
  if (from > through || through > receivedAt.slice(0, 10) || Date.parse(receivedAt) > Date.now()) {
    throw new Error('Invalid request date range');
  }
  if (input.suspended !== undefined && !Array.isArray(input.suspended)) throw new Error('Invalid suspension list');
  const suspended = (input.suspended ?? []).map((item) => ({
    reference: opaque(item.reference, 'suspended disclosure'), reviewRef: opaque(item.reviewRef, 'suspension review'),
  })).sort((a, b) => a.reference.localeCompare(b.reference));
  const held = new Set(suspended.map((item) => item.reference));
  if (held.size !== suspended.length) throw new Error('Duplicate suspended disclosure');
  const parameters = JSON.stringify({ subject, from, through, receivedAt, suspended,
    coverageRef: opaque(input.coverageRef, 'coverage review reference'),
  });

  return transaction(db, () => {
    const existing = db.prepare('SELECT parameters, report FROM requests WHERE reference = ?').get(reference);
    if (existing) {
      if (existing.parameters !== parameters) throw new Error('Request reference has different parameters');
      return existing.report;
    }
    const rows = db.prepare('SELECT reference, record FROM disclosures WHERE subject = ? AND disclosed_on BETWEEN ? AND ? ORDER BY disclosed_on, reference')
      .all(subject, from, through);
    for (const ref of held) {
      if (!rows.some((row) => row.reference === ref)) throw new Error('Suspension does not match this subject and date range');
    }
    const lines = ['Accounting of disclosures', `Request ${reference}`, `Period ${from} through ${through}`];
    let count = 0;
    for (const row of rows) {
      const disclosure = JSON.parse(row.record);
      if (held.has(row.reference) || disclosure.disposition !== 'include') continue;
      count++;
      lines.push('', `Date: ${disclosure.disclosedOn}`, `Recipient: ${disclosure.recipient}`,
        ...(disclosure.address ? [`Address: ${disclosure.address}`] : []),
        `Information disclosed: ${disclosure.description}`, `Purpose: ${disclosure.purpose}`);
    }
    if (!count) lines.push('', 'No reportable disclosures for this period.');
    const report = lines.join('\n') + '\n';
    db.prepare('INSERT INTO requests (reference, parameters, report) VALUES (?, ?, ?)').run(reference, parameters, report);
    return report;
  });
}

export function recordResponse(db, input) {
  requireTenant(db, input);
  const reference = opaque(input.reference, 'request reference');
  const respondedAt = instant(input.respondedAt, 'response timestamp');
  const deliveryRef = opaque(input.deliveryRef, 'response delivery evidence');
  const response = JSON.stringify({ respondedAt, deliveryRef });
  transaction(db, () => {
    const request = db.prepare('SELECT parameters, response FROM requests WHERE reference = ?').get(reference);
    if (!request) throw new Error('Request has no prepared accounting');
    if (respondedAt < JSON.parse(request.parameters).receivedAt || Date.parse(respondedAt) > Date.now()) {
      throw new Error('Invalid response date');
    }
    if (request.response && request.response !== response) throw new Error('Response was already recorded');
    if (!request.response) db.prepare('UPDATE requests SET response = ? WHERE reference = ?').run(response, reference);
  });
}

function reportPath(directory, reference) {
  return path.join(directory, `accounting-${opaque(reference, 'request reference')}.txt`);
}

function verifyReport(file, report) {
  privateMember(file, false);
  if (readFileSync(file, 'utf8') !== report) throw new Error('The report differs from the prepared accounting');
}

function saveReport(directory, reference, report) {
  const destination = reportPath(directory, reference);
  const temp = mkdtempSync(path.join(directory, '.accounting-'));
  try {
    const file = path.join(temp, 'report');
    writeFileSync(file, report, { mode: 0o600, flag: 'wx' });
    try { linkSync(file, destination); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      verifyReport(destination, report);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function main() {
  const [command, directory, tenant, inputFile, ...extra] = process.argv.slice(2);
  if (!directory || !tenant || extra.length || !['init', 'record', 'prepare', 'respond'].includes(command)
    || (command === 'init' ? inputFile !== undefined : !inputFile)) {
    throw new Error('Usage: disclosure-accounting.mjs <init|record|prepare|respond> PRIVATE_DIRECTORY TENANT [INPUT.json]');
  }
  const db = openLedger(directory, tenant, command === 'init');
  try {
    if (command === 'init') return;
    privateMember(inputFile, false);
    const input = JSON.parse(readFileSync(inputFile, 'utf8'));
    if (command === 'record') recordDisclosure(db, input);
    if (command === 'respond') {
      requireTenant(db, input);
      const request = db.prepare('SELECT report FROM requests WHERE reference = ?').get(input.reference);
      if (!request) throw new Error('Request has no prepared accounting');
      verifyReport(reportPath(directory, input.reference), request.report);
      recordResponse(db, input);
    }
    if (command === 'prepare') saveReport(directory, input.reference, prepareAccounting(db, input));
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) {
    // SQLite and JSON parser diagnostics can include input values. Only emit
    // static validation messages and suppress library/OS error details.
    console.error(error.constructor === Error && !error.code ? error.message : 'Disclosure accounting could not complete');
    process.exitCode = 1;
  }
}
