// ============================================================
// G4 (A.5.3): independent approval of plugin trust grants.
//
// With REGULATED_MODE=true or INDEPENDENT_APPROVAL_REQUIRED=true, a grant
// (identity, scripts and assets, file prefixes, page-type access, capabilities,
// weaker privacy labels, unattended jobs)
// is recorded as a proposal instead of being applied. Another administrator
// approves it; the proposer cannot. Approval is refused as stale when the
// plugin's registration changed after the proposal, and the grant is then
// applied through the ordinary audited writer as the approver. Revocations
// reduce trust and apply directly.
// ============================================================

import type { AppContext } from '../../core/http/context';
import type { Env } from '../../types';
import { captureAccessAuthorization } from '../../core/auth/access/access-authorization';
import { mutationAuditEvidence } from '../../core/compliance/audit/receipts';
import { classFor } from '../../core/compliance/classification/model';
import { abortIf } from '../../core/db/transaction-guard';
import type { PluginApprovalChange } from './approval-evidence';

export const GRANT_ACTIONS: ReadonlySet<string> = new Set([
  'plugin.identity.approve', 'plugin.asset.approve', 'plugin.asset.approve_all', 'plugin.file_prefix.approve',
  'plugin.page_type.approve', 'plugin.page_type.approve_all', 'plugin.capability.approve', 'plugin.labels.approve',
  'plugin.service_job.approve',
]);

export function independentApprovalRequired(env: Env): boolean {
  return env.REGULATED_MODE === 'true' || env.INDEPENDENT_APPROVAL_REQUIRED === 'true';
}

export interface ApprovalProposal {
  id: string;
  pluginRowId: number;
  action: string;
  key: string | null;
  access: string | null;
  base: string;
  proposedBy: number;
  proposedAt: string;
  state: 'pending' | 'approving' | 'approved' | 'rejected' | 'stale';
}

/** The registration a grant applies to: a different plugin behind the same id makes a proposal stale. */
export async function registrationBase(env: Env, pluginRowId: number): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT p.uuid, p.url, p.enabled, i.manifest_id FROM plugins p
    LEFT JOIN plugin_identity_approvals i ON i.plugin_row_id = p.id WHERE p.id = ?`).bind(pluginRowId)
    .first<{ uuid: string; url: string; enabled: number; manifest_id: string | null }>();
  return row ? JSON.stringify([row.uuid, row.url, row.enabled, row.manifest_id]) : null;
}

/** Record a grant for another administrator to approve. 'missing' when the plugin is gone. */
export async function proposeGrant(c: AppContext, change: PluginApprovalChange): Promise<'proposed' | 'missing'> {
  const base = await registrationBase(c.env, change.id);
  if (!base) return 'missing';
  const user = c.get('user');
  const authority = await captureAccessAuthorization(c.env, user, 'plugin:manage');
  if (!authority.allowed) throw new Error('Plugin approval permission changed');
  const id = crypto.randomUUID();
  const evidence = mutationAuditEvidence(c, {
    action: 'plugin.approval-propose', entityType: 'plugin_approval_proposal', entityId: id,
    detail: { plugin_row_id: change.id, approval_action: change.action, approval_key: change.key ?? null, access: change.access ?? null },
  }, classFor(authority.policy, 'table', 'plugin_approval_proposals') ?? 'none', { requirePreviousChange: true, policy: authority.policy });
  await c.env.DB.batch([
    authority.guard(),
    c.env.DB.prepare(`INSERT INTO plugin_approval_proposals (id, plugin_row_id, action, approval_key, access, base, proposed_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(id, change.id, change.action, change.key ?? null, change.access ?? null, base, Number(user.sub)),
    evidence.write,
    evidence.guard,
  ]);
  return 'proposed';
}

interface ProposalRow {
  id: string; plugin_row_id: number; action: string; approval_key: string | null; access: string | null;
  base: string; proposed_by: number; proposed_at: string; state: ApprovalProposal['state'];
}
const toProposal = (row: ProposalRow): ApprovalProposal => ({
  id: row.id, pluginRowId: row.plugin_row_id, action: row.action, key: row.approval_key, access: row.access,
  base: row.base, proposedBy: row.proposed_by, proposedAt: row.proposed_at, state: row.state,
});

export async function proposal(env: Env, id: string): Promise<ApprovalProposal | null> {
  const row = await env.DB.prepare('SELECT * FROM plugin_approval_proposals WHERE id = ?').bind(id).first<ProposalRow>();
  return row ? toProposal(row) : null;
}

export async function pendingProposals(env: Env, limit = 100): Promise<ApprovalProposal[]> {
  const { results } = await env.DB.prepare("SELECT * FROM plugin_approval_proposals WHERE state = 'pending' ORDER BY rowid LIMIT ?")
    .bind(limit).all<ProposalRow>();
  return results.map(toProposal);
}

/** Move a proposal between states with audit evidence, in one batch. False when it was no longer in `from`. */
export async function transitionProposal(c: AppContext, item: ApprovalProposal, from: ApprovalProposal['state'],
  to: ApprovalProposal['state'], action: string, extraGuard?: string): Promise<boolean> {
  const user = c.get('user');
  const authority = await captureAccessAuthorization(c.env, user, 'plugin:manage');
  if (!authority.allowed) throw new Error('Plugin approval permission changed');
  const evidence = mutationAuditEvidence(c, {
    action, entityType: 'plugin_approval_proposal', entityId: item.id,
    detail: { plugin_row_id: item.pluginRowId, approval_action: item.action, approval_key: item.key, access: item.access,
      proposed_by: item.proposedBy, from, to },
  }, classFor(authority.policy, 'table', 'plugin_approval_proposals') ?? 'none', { requirePreviousChange: true, policy: authority.policy });
  try {
    await c.env.DB.batch([
      authority.guard(),
      c.env.DB.prepare(`UPDATE plugin_approval_proposals SET state = ?, decided_by = ?, decided_at = CURRENT_TIMESTAMP
        WHERE id = ? AND state = ?${extraGuard ? ` AND ${extraGuard}` : ''}`).bind(to, Number(user.sub), item.id, from),
      evidence.write,
      evidence.guard,
      abortIf(c.env, 'NOT EXISTS (SELECT 1 FROM plugin_approval_proposals WHERE id = ? AND state = ?)', [item.id, to]),
    ]);
    return true;
  } catch (error) {
    if ((await proposal(c.env, item.id))?.state !== from) return false;
    throw error;
  }
}
