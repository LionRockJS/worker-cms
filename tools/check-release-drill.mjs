import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function instant(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}

export function drillRefusals(release, version, runtime, operator, responseSeconds) {
  const errors = [];
  if (runtime.failure) errors.push(`Deployment drill failed: ${runtime.failure}`);
  if (runtime.profile !== release.profile) errors.push('Deployed profile mismatch');
  if (runtime.commit !== release.commit || runtime.versionId !== version) errors.push('Deployed release mismatch');
  if (!/^[a-f0-9-]{36}$/i.test(runtime.drillId ?? '') || !/^[a-f0-9-]{36}$/i.test(version)
    || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(runtime.source ?? '')) errors.push('Missing deployment, source or drill identity');
  const sent = instant(runtime.sentAt);
  const received = instant(runtime.receivedAt);
  if (!(received >= sent)) errors.push('Missing or invalid independent receiver acknowledgement');
  const acknowledged = instant(operator?.acknowledgedAt);
  if (!operator || operator.drillId !== runtime.drillId || operator.source !== runtime.source
    || !(acknowledged >= received) || !/^[\w.:/#-]{1,100}$/.test(operator.reference ?? '')) {
    errors.push('Missing or invalid operator acknowledgement');
  } else if (!(Number.isSafeInteger(responseSeconds) && responseSeconds > 0)
    || acknowledged - sent > responseSeconds * 1000) {
    errors.push('Operator acknowledgement did not meet the approved response window');
  }
  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [releaseFile, version, runtimeFile, operatorFile, seconds] = process.argv.slice(2);
    if (!runtimeFile) throw new Error('Use: check-release-drill.mjs RELEASE VERSION RUNTIME_RECEIPT OPERATOR_RECEIPT RESPONSE_SECONDS');
    const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
    const release = read(releaseFile);
    if (!Array.isArray(release.unmet) || release.unmet.length !== 0 || !/^[a-f0-9]{64}$/.test(release.artifactDigest ?? '')) {
      throw new Error('Supply a successful W16 release verification receipt');
    }
    const errors = drillRefusals(release, version, read(runtimeFile), operatorFile && read(operatorFile), Number(seconds));
    if (errors.length) throw new Error(errors.join('\n'));
    console.log('Deployment identity, receiver delivery and operator acknowledgement verified');
  } catch (error) {
    console.error(`ERROR release drill: ${error.message}`);
    process.exitCode = 1;
  }
}
