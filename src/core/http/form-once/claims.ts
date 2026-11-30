import { base64urlEncode, verifySubmittedToken } from './token';

/** Claims expire after 30 minutes and are removed by Durable Object alarms. */
const FORM_ONCE_RETENTION_MS = 30 * 60 * 1000;

/** Fixed sharding bounds the number of Durable Objects while allowing
 *  unrelated form submissions to coordinate independently. */
const FORM_ONCE_SHARDS = 64;

export type FormOnceClaim = 'claimed' | 'duplicate' | 'unverified';

interface HasFormOnceBinding {
  FORM_ONCE: DurableObjectNamespace;
}

interface FormOnceClaimResponse {
  claim?: FormOnceClaim;
}

async function formOnceTarget(
  namespace: DurableObjectNamespace,
  submitted: string,
): Promise<{ stub: DurableObjectStub; tokenHash: string }> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(submitted)));
  const shard = digest[0] % FORM_ONCE_SHARDS;
  const tokenHash = base64urlEncode(digest);
  const id = namespace.idFromName(`form-once-${shard}`);
  return { stub: namespace.get(id), tokenHash };
}

/**
 * Atomically claims a submitted token. 'duplicate' means this exact value was
 * already claimed — the submission is a repeat and must not be forwarded.
 * 'unverified' covers missing, malformed, forged, and expired tokens; callers
 * allow those through so the existing session handles authentication.
 */
export async function claimFormOnceToken(
  env: HasFormOnceBinding,
  secret: string,
  submitted: string | null,
): Promise<FormOnceClaim> {
  if (!submitted) return 'unverified';
  if (!(await verifySubmittedToken(secret, submitted))) return 'unverified';

  const { stub, tokenHash } = await formOnceTarget(env.FORM_ONCE, submitted);
  const response = await stub.fetch('https://form-once/claim', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      action: 'claim',
      tokenHash,
      expiresAt: Date.now() + FORM_ONCE_RETENTION_MS,
    }),
  });
  if (!response.ok) throw new Error(`form-once claim failed: ${response.status}`);
  const result = await response.json() as FormOnceClaimResponse;
  if (result.claim !== 'claimed' && result.claim !== 'duplicate') {
    throw new Error('form-once claim returned an invalid response');
  }
  return result.claim;
}

/** Releases a claim after the downstream work failed, so a retry of the same
 *  form (same token) is not misread as a duplicate. */
export async function releaseFormOnceToken(env: HasFormOnceBinding, submitted: string): Promise<void> {
  try {
    const { stub, tokenHash } = await formOnceTarget(env.FORM_ONCE, submitted);
    const response = await stub.fetch('https://form-once/release', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'release', tokenHash }),
    });
    if (!response.ok) throw new Error(`form-once release failed: ${response.status}`);
  } catch (error) {
    // Worst case the user sees one spurious "already submitted" on retry.
    console.error('form-once: failed to release claim', error);
  }
}
