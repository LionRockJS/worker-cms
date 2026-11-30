import { BUILD_COMMIT } from '../../generated/build-info';
import { monitorSource, outageEnabled } from '../../core/compliance/audit/audit-outages';
import type { Env } from '../../types';

interface ExpectedRelease {
  profile: 'ordinary' | 'regulated';
  commit: string;
  versionId: string;
}

export function releaseExpectation(value: unknown): ExpectedRelease | null {
  if (!value || typeof value !== 'object') return null;
  const { profile, commit, versionId } = value as Partial<ExpectedRelease>;
  if ((profile !== 'ordinary' && profile !== 'regulated') ||
      typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit) ||
      typeof versionId !== 'string' || !/^[a-f0-9-]{36}$/i.test(versionId)) return null;
  return { profile, commit, versionId };
}

export async function runReleaseDrill(env: Env, expected: ExpectedRelease) {
  const profile = env.REGULATED_MODE === 'true' ? 'regulated' : 'ordinary';
  const versionId = env.CF_VERSION_METADATA?.id ?? null;
  const observed = { profile, commit: BUILD_COMMIT, versionId };
  if (expected.profile !== profile) return { ...observed, failure: 'profile-mismatch' } as const;
  if (expected.commit !== BUILD_COMMIT || expected.versionId !== versionId) {
    return { ...observed, failure: 'release-mismatch' } as const;
  }
  if (!outageEnabled(env)) return { ...observed, failure: 'monitoring-disabled' } as const;
  const source = monitorSource(env);
  if (!source || !env.AUDIT_MONITOR) return { ...observed, failure: 'receiver-unconfigured' } as const;

  const drill = { ...observed, source, drillId: crypto.randomUUID(), sentAt: new Date().toISOString() };
  try {
    const response = await env.AUDIT_MONITOR.fetch('https://audit-monitor.internal/release-drills', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(2000),
      body: JSON.stringify({ version: 1, kind: 'synthetic-audit-outage', ...drill }),
    });
    const receivedAt = response.headers.get('x-audit-received-at') ?? '';
    const acknowledgedId = response.headers.get('x-audit-drill-id');
    await response.body?.cancel();
    if (!response.ok) return { ...drill, failure: 'receiver-unavailable' } as const;
    const received = Date.parse(receivedAt);
    if (acknowledgedId !== drill.drillId || !Number.isFinite(received)
      || new Date(received).toISOString() !== receivedAt || received < Date.parse(drill.sentAt) || received > Date.now()) {
      return { ...drill, failure: 'receiver-ack-missing' } as const;
    }
    return { ...drill, receivedAt };
  } catch {
    return { ...drill, failure: 'receiver-unavailable' } as const;
  }
}
