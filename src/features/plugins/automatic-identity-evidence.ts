import type { Env } from '../../types';
import type { PluginRecord, PluginManifest } from './types';
import { REGISTRY, IDENTITY } from './evidence-common';
import { ServiceMutationUnavailableError } from '../../core/compliance/audit/receipts';
import type { AuditActor } from '../../core/compliance/audit/types';
import { resolveDataClasses } from '../../core/compliance/classification/resolve';
import { guard, fingerprint, json, resultGuard, type Row } from '../../core/db/bounded-mutation';
import { beginSystemAuditedMutation } from '../../core/compliance/evidence/audited-mutation/runner';
import type { SnapshotSpec } from '../../core/compliance/evidence/audited-mutation/contracts';
import { recordAuditOutage } from '../../core/compliance/audit/audit-outages';
import { assertRegulatedWritesAllowed } from '../../core/compliance/regulated/writes';

const actor: AuditActor = { userId: null, roles: null, sessionSid: null, via: 'service:plugin-registry' };

/** The enabled host registration authorizes first use. Keep the observed
 * security binding across the manifest exchange. */
export async function claimAutomaticPluginIdentity(env: Env, observed: PluginRecord, manifest: PluginManifest): Promise<boolean> {
  assertRegulatedWritesAllowed(env);
  try {
    if (!Number.isSafeInteger(observed.id) || observed.id <= 0 || !/^[a-z][a-z0-9-]{0,63}$/.test(manifest.id)) {
      throw new Error('Unsafe claim');
    }
    const policy = await resolveDataClasses(env, true);
    if (!policy.ok) throw new Error('Claim policy unavailable');

    const action = 'plugin.identity-claim-source-read';
    const registryArgs = [observed.id];
    const pinWhere = 'plugin_row_id=? OR manifest_id=?';
    const pinArgs = [observed.id, manifest.id];
    const pinSnapshot: SnapshotSpec = {
      table: 'plugin_identity_approvals', fields: IDENTITY, where: pinWhere, args: pinArgs,
      read: { action, kind: 'table', key: 'plugin_identity_approvals', targetType: 'plugin_identity', id: row => String(row.plugin_row_id) },
    };
    const claimClasses: Array<['table' | 'plugin', string]> = [
      ['table', 'plugins'], ['table', 'plugin_identity_approvals'], ['plugin', manifest.id],
    ];
    const matches = (pins: Row[]) => pins.some(pin => pin.plugin_row_id === observed.id && pin.manifest_id === manifest.id);
    const mutation = await beginSystemAuditedMutation(env, {
      snapshot: {
        registrations: {
          table: 'plugins', fields: REGISTRY, where: 'id=?', args: registryArgs,
          read: { action, kind: 'table', key: 'plugins', targetType: 'plugin', id: row => String(row.id) },
        },
        pins: pinSnapshot,
      },
      classify: ({ registrations, pins }) => {
        const [current] = registrations;
        if (current?.enabled !== 1 || (['id', 'uuid', 'url', 'secret'] as const).some(field => current[field] !== observed[field])) {
          throw new Error('Claim registration changed');
        }
        return [...claimClasses, ...pins.map((pin): ['plugin', string] => ['plugin', String(pin.manifest_id)])];
      },
    }, { actor, policy, check: () => [] });

    const { registrations, pins } = mutation.rows;
    if (pins.length) {
      await mutation.commit(() => null);
      return matches(pins);
    }
    const registryGuard = () => guard({ env }, 'plugins', REGISTRY, registrations, 'id=?', registryArgs);
    // Prepare the clock before the write batch eligible for winner recovery.
    const clock = await env.DB.prepare('SELECT CURRENT_TIMESTAMP AS now').first<{ now: string }>();
    if (!clock) throw new Error('Clock unavailable');
    const detail = {
      id: observed.id, claim_mode: 'first_resolution', identity_fingerprint: await fingerprint(manifest.id),
      manifest_fingerprint: await fingerprint(json(manifest)),
    };
    const expectedPin = {
      plugin_row_id: observed.id, manifest_id: manifest.id, approved_by: '', created_at: null, updated_at: null,
    };
    const expect = [
      resultGuard({ env }, 'plugin_identity_approvals', IDENTITY, [expectedPin], clock.now, pinWhere, pinArgs),
      registryGuard(),
    ];

    try {
      await mutation.commit((_rows, tools) => ({
        groups: [{
          writes: [{ sql: "INSERT INTO plugin_identity_approvals(plugin_row_id,manifest_id,approved_by) VALUES (?,?,'')", args: pinArgs }],
          evidence: {
            entry: { action: 'plugin.identity.claim', entityType: 'plugin', entityId: String(registrations[0].uuid), detail },
            dataClass: tools.dataClass(),
          },
        }],
        expect,
      }));
    } catch (error) {
      // A SQLite rollback permits a read-only check for a committed winner.
      // An uncertain acknowledgment propagates to the outage path.
      if (!(error instanceof Error) || !/^D1_ERROR:.*SQLITE_/s.test(error.message)) throw error;
      const winner = await beginSystemAuditedMutation(env, {
        snapshot: { pins: pinSnapshot },
        classify: ({ pins }) => {
          if (!matches(pins)) throw error;
          return claimClasses;
        },
      }, { actor, policy, check: () => [registryGuard()] });
      await winner.commit(() => null);
    }
    return true;
  } catch {
    await recordAuditOutage(env, 'health', [], actor, undefined, { captureIncomplete: true });
    throw new ServiceMutationUnavailableError();
  }
}
