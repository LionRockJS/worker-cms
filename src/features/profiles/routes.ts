// Sub-account management (docs/sub-account-plan.md, stage 2), mounted under /admin.
//
// /sub-accounts        Managers verify their PIN in this session before changes.
// /sub-accounts/setup  Site administrators enrol and activate shared logins.

import { Hono } from 'hono';
import type { Env, Variables } from '../../types';
import type { AppContext } from '../../core/http/context';
import { renderPage } from '../../core/render/chrome';
import { adminLayout } from '../../core/render/admin-layout';
import { escHtml } from '../../core/render/html';
import { notice, readNotice } from '../../core/http/notice';
import { abortIf } from '../../core/db/transaction-guard';
import { captureAccessAuthorization, captureSelfAuthorization } from '../../core/auth/access/access-authorization';
import { resolveRolePermissions } from '../../core/auth/access/roles';
import { userCan } from '../../core/auth/access/permissions';
import { accessCookieName, clearAuthCookie, refreshCookieName } from '../../core/auth/sessions/cookies';
import { requirePermission } from '../../core/auth/access/guards';
import { recordAuthDenial } from '../../core/compliance/audit/denials';
import { FieldCryptoError, parseKeyring } from '../../core/compliance/field-crypto/keyring';
import { pinProblem } from './pin';
import { challengeCookieName, checkPin, clearFailures } from './chooser';
import {
  assignableRoles, currentManager, familyEvidence, familySchemaReady, knownRoles, listMembers, managerGuard, memberOf,
  memberRoleAllowed, otherManagerGuard, recoveryCodeStatements, sessionRevocation, setPinStatement, type Manager, type Member,
} from './family';

const subAccounts = new Hono<{ Bindings: Env; Variables: Variables }>();

const KEYRING_WARNING = 'PIN storage is unavailable. Configure the PII_KEYRING secret or restore the existing keyring before activating sub-accounts.';

function pinKeyVersions(env: Env): number[] {
  try {
    return [...parseKeyring(env.PII_KEYRING).idx.keys.keys()];
  } catch (error) {
    if (error instanceof FieldCryptoError) return [];
    throw error;
  }
}

const BUTTON = 'rounded-md bg-indigo-600 px-3 py-2 text-sm font-semibold text-white hover:bg-indigo-700';
const SMALL = 'rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-700 hover:bg-gray-50';
const INPUT = 'rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900';
const PIN_INPUT = (name: string, label: string) => `<label class="flex flex-col gap-1 text-sm font-medium text-gray-700">${escHtml(label)}
  <input type="password" name="${name}" inputmode="numeric" pattern="[0-9]*" maxlength="12" autocomplete="off" required class="${INPUT}"></label>`;

const PIN_MESSAGES: Record<string, string> = {
  pin_not_digits: 'A PIN uses digits only.',
  pin_too_short: 'That PIN is too short.',
  pin_too_long: 'A PIN has at most 12 digits.',
  pin_too_simple: 'A manager PIN cannot be a run like 123456 or one repeated digit.',
  pin_mismatch: 'The two PINs do not match.',
};

function page(c: AppContext, title: string, body: string, status: 200 | 400 | 401 | 403 | 409 | 429 = 200): Promise<Response> {
  return renderPage(c, (views, props) => adminLayout(views, props, { title, body: `<div class="mx-auto max-w-3xl p-4 sm:p-6">
    <h1 class="text-2xl font-bold text-gray-900">${escHtml(title)}</h1>${body}</div>` }), {}, c.env.VIEWS, status);
}

function message(text: string, kind: 'flash' | 'error') {
  if (!text) return '';
  const tone = kind === 'error' ? 'bg-red-50 border-red-200 text-red-700' : 'bg-green-50 border-green-200 text-green-700';
  return `<div class="mt-4 rounded-md border p-3 text-sm ${tone}" role="${kind === 'error' ? 'alert' : 'status'}">${escHtml(text)}</div>`;
}

async function back(c: AppContext, text: string, kind: 'flash' | 'error' = 'flash', to = '/admin/sub-accounts') {
  return c.redirect(`${to}?${await notice(c, text, kind)}`, 303);
}

/** A new PIN and its confirmation, or why they are not acceptable. */
function newPin(form: Record<string, unknown>, manager: boolean): { pin: string } | { problem: string } {
  const pin = typeof form.pin === 'string' ? form.pin : '';
  if (pin !== form.confirm) return { problem: PIN_MESSAGES.pin_mismatch };
  const problem = pinProblem(pin, manager);
  return problem ? { problem: PIN_MESSAGES[problem] } : { pin };
}

function codesPage(c: AppContext, codes: string[]) {
  return page(c, 'Recovery codes', `<p class="mt-4 text-sm text-gray-700">Keep these somewhere only you can reach. Each code resets your
    manager PIN once, from the "Who's signing in?" screen. They are shown only now; making new codes replaces them.</p>
    <ul class="mt-4 grid grid-cols-2 gap-2 font-mono text-sm">${codes.map((code) => `<li class="rounded-md border border-gray-200 px-3 py-2">${escHtml(code)}</li>`).join('')}</ul>
    <p class="mt-6"><a class="${BUTTON}" href="/admin/sub-accounts">Done</a></p>`);
}

// ── Manager: setup, verification, own PIN and recovery codes ────────────────

async function requireManager(c: AppContext, fresh = true): Promise<Manager | Response> {
  const current = await currentManager(c);
  if (!current) return c.text('Only a manager of this login can manage its sub-accounts.', 403);
  if (fresh && !current.fresh) return back(c, 'Enter your PIN to continue.', 'error');
  return current;
}

function memberRows(members: Member[], self: number, roles: string[]) {
  const roleOptions = (current: string) => roles.map((role) => `<option value="${escHtml(role)}"${role === current ? ' selected' : ''}>${escHtml(role)}</option>`).join('');
  return members.map((member) => {
    const base = `/admin/sub-accounts/members/${member.id}`;
    const status = [member.disabled ? 'Disabled' : 'Active', member.can_manage_profiles ? 'Manager' : '',
      member.has_pin ? '' : 'No PIN', member.wait_seconds ? `Waiting ${Math.ceil(member.wait_seconds / 60)} min` : '',
      member.failed_attempts ? `${member.failed_attempts} wrong PIN(s)` : '', member.alerted ? 'Alert: 10 wrong PINs' : '']
      .filter(Boolean).join(' · ');
    const form = (action: string, label: string, extra = '') => `<form method="post" action="${base}/${action}" class="inline-flex items-end gap-2">${extra}<button class="${SMALL}">${escHtml(label)}</button></form>`;
    const protectedAccount = member.id !== self && !memberRoleAllowed(member.role, roles);
    const actions = protectedAccount ? '<span class="text-xs text-gray-500">Only this person can manage their privileged sub-account.</span>' : [
      member.id !== self && !member.disabled ? form('disable', 'Disable') : '',
      member.disabled ? form('enable', 'Enable') : '',
      member.failed_attempts || member.wait_seconds ? form('clear-delay', 'Clear delay') : '',
      `<details class="mt-2"><summary class="cursor-pointer text-xs text-indigo-700">Reset PIN</summary>
        <form method="post" action="${base}/pin" class="mt-2 flex flex-col gap-2">${PIN_INPUT('pin', 'New PIN')}${PIN_INPUT('confirm', 'New PIN again')}<button class="${SMALL}">Reset PIN</button></form></details>`,
      member.can_manage_profiles
        ? (member.id !== self ? form('manager', 'Remove manager', '<input type="hidden" name="action" value="demote">') : '')
        : `<details class="mt-2"><summary class="cursor-pointer text-xs text-indigo-700">Make manager</summary>
          <form method="post" action="${base}/manager" class="mt-2 flex flex-col gap-2"><input type="hidden" name="action" value="promote">
          ${PIN_INPUT('pin', 'Their new manager PIN (6+ digits)')}${PIN_INPUT('confirm', 'Again')}<button class="${SMALL}">Make manager</button></form></details>`,
      member.can_manage_profiles ? '' : `<form method="post" action="${base}/role" class="mt-2 inline-flex gap-2"><select name="role" class="${INPUT}">${roleOptions(member.role)}</select><button class="${SMALL}">Set role</button></form>`,
    ].filter(Boolean).join(' ');
    return `<li class="border-b border-gray-100 py-3"><div class="font-semibold text-gray-900">${escHtml(member.name || 'Member')}
      <span class="ml-2 text-xs font-normal text-gray-500">${escHtml(member.role)}</span></div>
      <div class="text-xs text-gray-500">${escHtml(status)}</div><div class="mt-2 flex flex-wrap items-start gap-2">${actions}</div></li>`;
  }).join('');
}

const OTHER_MEMBERS = 'Move or remove all other members before switching, including disabled members. Ask a site administrator to preserve their data first.';

function individualSettings(current: Manager, members: Member[]): string {
  if (current.mode !== 'profiles' || !current.oauthId) return '';
  const heading = '<h2 class="mt-6 text-lg font-semibold text-gray-900">Switch to individual account</h2>';
  if (members.length !== 1) return heading + `<p class="mt-2 text-sm text-gray-700">${OTHER_MEMBERS}</p>`;
  return heading + `<p data-explanation class="mt-2 text-sm text-gray-700">You keep your account, roles and data. This signs you out on all devices and removes your PIN and recovery codes.
    Anyone who can sign in with a linked provider will have direct access to your account. Secure those accounts and end other provider sessions first.</p>
    <form method="post" action="/admin/sub-accounts/individual" class="mt-4 flex max-w-sm flex-col gap-3">
      <label class="text-sm"><input type="checkbox" name="exclusive" value="yes" required> Only I can access every linked sign-in.</label>
      ${PIN_INPUT('pin', 'Current manager PIN')}
      <button class="${BUTTON}">Switch to individual account</button>
    </form>`;
}

subAccounts.get('/', async (c) => {
  const current = await currentManager(c);
  if (!current && await userCan(c, 'users:manage')) return c.redirect('/admin/sub-accounts/setup');
  if (!current) return c.text('Only a manager of this login can manage its sub-accounts.', 403);
  if (!pinKeyVersions(c.env).length) {
    return page(c, 'Sub-accounts', message('PIN storage is unavailable. Ask the site administrator to check the keyring.', 'error'), 409);
  }
  const flash = message(await readNotice(c), 'flash') + message(await readNotice(c, 'error'), 'error');
  if (!current.hasPin) {
    return page(c, 'Set up sub-accounts', `${flash}<p data-explanation class="mt-4 text-sm text-gray-700">Choose your manager PIN: at least 6 digits,
      not a run like 123456 and not one repeated digit. You will then get recovery codes to keep privately.</p>
      <form method="post" action="/admin/sub-accounts/pin" class="mt-4 flex max-w-sm flex-col gap-3">${PIN_INPUT('pin', 'Manager PIN')}${PIN_INPUT('confirm', 'Manager PIN again')}
      <button class="${BUTTON}">Save PIN</button></form>`);
  }
  if (!current.fresh) {
    return page(c, 'Sub-accounts', `${flash}<p data-explanation class="mt-4 text-sm text-gray-700">Enter your manager PIN to manage sub-accounts.</p>
      <form method="post" action="/admin/sub-accounts/verify" class="mt-4 flex max-w-sm flex-col gap-3">${PIN_INPUT('pin', 'Manager PIN')}
      <button class="${BUTTON}">Continue</button></form>`);
  }
  const [members, map, canActivate] = await Promise.all([
    listMembers(c.env, current.accountId), resolveRolePermissions(c.env, true), userCan(c, 'users:manage'),
  ]);
  const roles = assignableRoles(c.env, map);
  const waiting = current.mode === 'individual'
    ? `<p class="mt-4 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">Keep this login private until sub-accounts are active. ${canActivate
      ? '<a class="underline" href="/admin/sub-accounts/setup">Go to activation</a>'
      : 'Ask a site administrator to activate sub-accounts.'}</p>`
    : '';
  return page(c, 'Sub-accounts', `${flash}${waiting}
    <h2 class="mt-6 text-lg font-semibold text-gray-900">Members</h2><ul>${memberRows(members, current.id, roles)}</ul>
    <h2 class="mt-6 text-lg font-semibold text-gray-900">Add a member</h2>
    ${roles.length ? `<form method="post" action="/admin/sub-accounts/members" class="mt-2 flex max-w-sm flex-col gap-3">
      <label class="flex flex-col gap-1 text-sm font-medium text-gray-700">Name<input name="name" maxlength="80" required class="${INPUT}"></label>
      <label class="flex flex-col gap-1 text-sm font-medium text-gray-700">Role<select name="role" class="${INPUT}">${roles.map((role) => `<option>${escHtml(role)}</option>`).join('')}</select></label>
      ${PIN_INPUT('pin', 'Their PIN (4+ digits)')}${PIN_INPUT('confirm', 'Their PIN again')}<button class="${BUTTON}">Add member</button></form>`
      : '<p class="mt-2 text-sm text-gray-600">No role is limited enough for a sub-account member yet. Ask a site administrator.</p>'}
    <h2 class="mt-6 text-lg font-semibold text-gray-900">Your PIN and recovery codes</h2>
    <form method="post" action="/admin/sub-accounts/pin" class="mt-2 flex max-w-sm flex-col gap-3">${PIN_INPUT('pin', 'New manager PIN')}${PIN_INPUT('confirm', 'New manager PIN again')}<button class="${BUTTON}">Change my PIN</button></form>
    <form method="post" action="/admin/sub-accounts/recovery-codes" class="mt-4"><button class="${SMALL}">Make new recovery codes</button></form>
    ${individualSettings(current, members)}`);
});

async function verifyManagerPin(c: AppContext, current: Manager, pin: unknown) {
  const checked = await checkPin(c, current.id, current.accountId, typeof pin === 'string' ? pin : '');
  if (!checked.ok) {
    await recordAuthDenial(c, 'auth.profile', { reason: checked.reason });
    return back(c, checked.reason === 'pin_delayed' ? `Try again in ${Math.ceil(checked.waitSeconds / 60)} minute(s).` : 'That PIN is not right.', 'error');
  }
  return checked;
}

subAccounts.post('/individual', async (c) => {
  const current = await requireManager(c, false);
  if (current instanceof Response) return current;
  if (current.mode !== 'profiles' || !current.oauthId || !current.hasPin) return c.text('Forbidden', 403);
  const others = 'SELECT 1 FROM users WHERE login_account_id = ? AND id <> ?';
  const scope = [current.accountId, current.id];
  if (await c.env.DB.prepare(others).bind(...scope).first()) return back(c, OTHER_MEMBERS, 'error');
  const form = await c.req.parseBody();
  if (form.exclusive !== 'yes') return back(c, 'Confirm that only you can access every linked sign-in.', 'error');
  const checked = await verifyManagerPin(c, current, form.pin);
  if (checked instanceof Response) return checked;

  const revoked = await sessionRevocation(c.env, 'account', current.accountId);
  const evidence = await familyEvidence(c, { action: 'profile.deactivate', entityType: 'login_account', entityId: current.accountId,
    detail: { revoked_session_ids: revoked.ids } });
  // A concurrent member addition, PIN reset or provider change cancels the entire switch.
  await c.env.DB.batch([
    managerGuard(c.env, current, false),
    abortIf(c.env, `EXISTS (${others})`, scope),
    c.env.DB.prepare("UPDATE login_accounts SET login_mode = 'individual', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND login_mode = 'profiles'")
      .bind(current.accountId),
    abortIf(c.env, 'changes() <> 1'),
    c.env.DB.prepare('UPDATE users SET can_manage_profiles = 0 WHERE id = ? AND oauth_id = ?').bind(current.id, current.oauthId),
    abortIf(c.env, 'changes() <> 1'),
    c.env.DB.prepare('DELETE FROM profile_pins WHERE user_id = ? AND pin_hash = ?').bind(current.id, checked.pinHash),
    abortIf(c.env, 'changes() <> 1'),
    c.env.DB.prepare('DELETE FROM profile_recovery_codes WHERE user_id = ?').bind(current.id),
    c.env.DB.prepare('DELETE FROM login_challenges WHERE login_account_id = ?').bind(current.accountId),
    ...revoked.statements, evidence.write, evidence.guard,
  ]);
  clearAuthCookie(c, challengeCookieName);
  clearAuthCookie(c, accessCookieName);
  clearAuthCookie(c, refreshCookieName);
  return c.redirect('/auth/login', 303);
});

subAccounts.post('/verify', async (c) => {
  const current = await requireManager(c, false);
  if (current instanceof Response) return current;
  const form = await c.req.parseBody();
  const checked = await verifyManagerPin(c, current, form.pin);
  if (checked instanceof Response) return checked;
  await c.env.DB.batch([
    managerGuard(c.env, current, false),
    clearFailures(c.env, current.id, checked.pinHash),
    abortIf(c.env, 'changes() <> 1'),
    c.env.DB.prepare('UPDATE sessions SET pin_verified_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').bind(current.sid, current.id),
    abortIf(c.env, 'changes() <> 1'),
  ]);
  return c.redirect('/admin/sub-accounts', 303);
});

subAccounts.post('/pin', async (c) => {
  const current = await requireManager(c, false);
  if (current instanceof Response) return current;
  // Changing a PIN needs the current one entered recently; setting the first does not.
  if (current.hasPin && !current.fresh) return back(c, 'Enter your PIN to continue.', 'error');
  const chosen = newPin(await c.req.parseBody(), true);
  if ('problem' in chosen) return back(c, chosen.problem, 'error');
  const first = !current.hasPin;
  const codes = first ? await recoveryCodeStatements(c.env, current.id) : null;
  const evidence = await familyEvidence(c, { action: first ? 'profile.pin.setup' : 'profile.pin.change', entityType: 'user', entityId: current.id,
    detail: { login_account_id: current.accountId } });
  await c.env.DB.batch([
    managerGuard(c.env, current, !first),
    abortIf(c.env, `(SELECT COUNT(*) FROM profile_pins WHERE user_id = ?) <> ?`, [current.id, first ? 0 : 1]),
    await setPinStatement(c.env, current.id, chosen.pin),
    ...(codes?.statements ?? []),
    // Entering the new PIN here counts as verification in this session.
    c.env.DB.prepare('UPDATE sessions SET pin_verified_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').bind(current.sid, current.id),
    evidence.write, evidence.guard,
  ]);
  return codes ? codesPage(c, codes.codes) : back(c, 'Your PIN was changed.');
});

subAccounts.post('/recovery-codes', async (c) => {
  const current = await requireManager(c);
  if (current instanceof Response) return current;
  const codes = await recoveryCodeStatements(c.env, current.id);
  const evidence = await familyEvidence(c, { action: 'profile.recovery.regenerate', entityType: 'user', entityId: current.id,
    detail: { login_account_id: current.accountId } });
  await c.env.DB.batch([managerGuard(c.env, current), ...codes.statements, evidence.write, evidence.guard]);
  return codesPage(c, codes.codes);
});

// ── Manager: members ─────────────────────────────────────────────────────────

subAccounts.post('/members', async (c) => {
  const current = await requireManager(c);
  if (current instanceof Response) return current;
  const form = await c.req.parseBody();
  const name = typeof form.name === 'string' ? form.name.trim().slice(0, 80) : '';
  const role = typeof form.role === 'string' ? form.role : '';
  if (!name) return back(c, 'Give the member a name.', 'error');
  const authority = await captureSelfAuthorization(c.env, c.get('user'));
  if (!authority.allowed) return c.text('Forbidden', 403);
  if (!memberRoleAllowed(role, assignableRoles(c.env, authority.roleMap))) return back(c, 'That role is not available to sub-account members.', 'error');
  const chosen = newPin(form, false);
  if ('problem' in chosen) return back(c, chosen.problem, 'error');
  if (!await familySchemaReady(c.env)) return back(c, 'This site needs a database upgrade before it can hold sub-account members. Ask a site administrator.', 'error');
  const evidence = await familyEvidence(c, { action: 'profile.member.create', entityType: 'login_account', entityId: current.accountId,
    detail: { role } });
  const results = await c.env.DB.batch([
    authority.guard(), managerGuard(c.env, current),
    c.env.DB.prepare(`INSERT INTO users (oauth_id, email, name, role, login_account_id)
      SELECT NULL, email, ?, ?, id FROM login_accounts WHERE id = ? RETURNING id`).bind(name, role, current.accountId),
    abortIf(c.env, 'changes() <> 1'),
    evidence.write, evidence.guard,
  ]);
  const id = (results[2].results[0] as { id: number }).id;
  // The PIN is bound to the new member's id, so it follows in its own batch.
  // Until it commits the member simply cannot sign in; a reset sets it.
  await c.env.DB.batch([
    authority.guard(), managerGuard(c.env, current),
    abortIf(c.env, 'NOT EXISTS (SELECT 1 FROM users WHERE id = ? AND login_account_id = ? AND role = ? AND can_manage_profiles = 0) OR EXISTS (SELECT 1 FROM profile_pins WHERE user_id = ?)', [id, current.accountId, role, id]),
    await setPinStatement(c.env, id, chosen.pin),
  ]);
  return back(c, `${name} was added.`);
});

/** Load a member of the manager's shared login, or answer for the route. */
async function target(c: AppContext) {
  const current = await requireManager(c);
  if (current instanceof Response) return current;
  const member = await memberOf(c.env, current.accountId, Number(c.req.param('id')));
  if (!member) return c.text('Not found', 404);
  // A manager can set another member's PIN, so granting this control over
  // a staff account would also grant access to that account's site roles.
  const authority = await captureSelfAuthorization(c.env, c.get('user'));
  const roles = assignableRoles(c.env, authority.roleMap);
  if (!authority.allowed || (member.id !== current.id && !memberRoleAllowed(member.role, roles))) {
    return c.text('You cannot change another person’s privileged sub-account.', 403);
  }
  const guards = [
    authority.guard(), managerGuard(c.env, current),
    abortIf(c.env, `NOT EXISTS (SELECT 1 FROM users WHERE id = ? AND login_account_id = ?
      AND role = ? AND can_manage_profiles = ?)`, [member.id, current.accountId, member.role, member.can_manage_profiles]),
  ];
  return { current, member, roles, guards };
}

subAccounts.post('/members/:id/disable', async (c) => {
  const found = await target(c);
  if (found instanceof Response) return found;
  const { current, member } = found;
  if (member.id === current.id) return back(c, 'You cannot disable yourself here.', 'error');
  const revoked = await sessionRevocation(c.env, 'user', member.id);
  const evidence = await familyEvidence(c, { action: 'profile.member.disable', entityType: 'user', entityId: member.id,
    detail: { login_account_id: current.accountId, ...(revoked.ids.length ? { revoked_session_ids: revoked.ids } : {}) } });
  await c.env.DB.batch([
    ...found.guards,
    ...(member.can_manage_profiles ? [otherManagerGuard(c.env, current.accountId, member.id)] : []),
    c.env.DB.prepare('UPDATE users SET disabled_at = CURRENT_TIMESTAMP WHERE id = ? AND disabled_at IS NULL').bind(member.id),
    abortIf(c.env, 'changes() <> 1'),
    ...revoked.statements, evidence.write, evidence.guard,
  ]);
  return back(c, `${member.name} was disabled and signed out.`);
});

subAccounts.post('/members/:id/enable', async (c) => {
  const found = await target(c);
  if (found instanceof Response) return found;
  const { current, member } = found;
  const evidence = await familyEvidence(c, { action: 'profile.member.enable', entityType: 'user', entityId: member.id, detail: { login_account_id: current.accountId } });
  await c.env.DB.batch([
    ...found.guards,
    c.env.DB.prepare('UPDATE users SET disabled_at = NULL WHERE id = ? AND disabled_at IS NOT NULL').bind(member.id),
    abortIf(c.env, 'changes() <> 1'), evidence.write, evidence.guard,
  ]);
  return back(c, `${member.name} was enabled.`);
});

subAccounts.post('/members/:id/pin', async (c) => {
  const found = await target(c);
  if (found instanceof Response) return found;
  const { current, member } = found;
  const chosen = newPin(await c.req.parseBody(), Boolean(member.can_manage_profiles));
  if ('problem' in chosen) return back(c, chosen.problem, 'error');
  const self = member.id === current.id;
  const revoked = self ? { ids: [], statements: [] } : await sessionRevocation(c.env, 'user', member.id);
  // One manager resetting another is recorded as such for the affected manager.
  const evidence = await familyEvidence(c, { action: 'profile.pin.reset', entityType: 'user', entityId: member.id,
    detail: { login_account_id: current.accountId, manager_reset: Boolean(member.can_manage_profiles) && !self,
      ...(revoked.ids.length ? { revoked_session_ids: revoked.ids } : {}) } });
  await c.env.DB.batch([
    ...found.guards,
    await setPinStatement(c.env, member.id, chosen.pin),
    ...revoked.statements, evidence.write, evidence.guard,
  ]);
  return back(c, `${member.name}'s PIN was reset${self ? '' : ' and they were signed out'}.`);
});

subAccounts.post('/members/:id/clear-delay', async (c) => {
  const found = await target(c);
  if (found instanceof Response) return found;
  const { current, member } = found;
  const evidence = await familyEvidence(c, { action: 'profile.pin.delay-clear', entityType: 'user', entityId: member.id, detail: { login_account_id: current.accountId } });
  await c.env.DB.batch([
    ...found.guards,
    c.env.DB.prepare('UPDATE profile_pins SET failed_attempts = 0, next_attempt_at = NULL, alerted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?').bind(member.id),
    evidence.write, evidence.guard,
  ]);
  return back(c, `${member.name} can try their PIN again now.`);
});

subAccounts.post('/members/:id/role', async (c) => {
  const found = await target(c);
  if (found instanceof Response) return found;
  const { current, member } = found;
  const role = String((await c.req.parseBody()).role ?? '');
  if (member.can_manage_profiles || !memberRoleAllowed(role, found.roles)) return back(c, 'That role is not available to sub-account members.', 'error');
  const evidence = await familyEvidence(c, { action: 'profile.member.role', entityType: 'user', entityId: member.id,
    detail: { login_account_id: current.accountId, role_before: member.role, role_after: role } });
  await c.env.DB.batch([
    ...found.guards,
    c.env.DB.prepare('UPDATE users SET role = ? WHERE id = ? AND role = ? AND can_manage_profiles = 0').bind(role, member.id, member.role),
    abortIf(c.env, 'changes() <> 1'), evidence.write, evidence.guard,
  ]);
  return back(c, `${member.name}'s role is now ${role}.`);
});

subAccounts.post('/members/:id/manager', async (c) => {
  const found = await target(c);
  if (found instanceof Response) return found;
  const { current, member } = found;
  const form = await c.req.parseBody();
  const revoked = await sessionRevocation(c.env, 'user', member.id);
  if (form.action === 'demote') {
    if (!member.can_manage_profiles || member.id === current.id) return back(c, 'Choose another manager to remove.', 'error');
    const evidence = await familyEvidence(c, { action: 'profile.manager.remove', entityType: 'user', entityId: member.id, detail: { login_account_id: current.accountId } });
    await c.env.DB.batch([
      ...found.guards, otherManagerGuard(c.env, current.accountId, member.id),
      c.env.DB.prepare('UPDATE users SET can_manage_profiles = 0 WHERE id = ? AND can_manage_profiles = 1').bind(member.id),
      abortIf(c.env, 'changes() <> 1'),
      c.env.DB.prepare('DELETE FROM profile_recovery_codes WHERE user_id = ?').bind(member.id),
      ...revoked.statements, evidence.write, evidence.guard,
    ]);
    return back(c, `${member.name} is no longer a manager.`);
  }
  if (member.can_manage_profiles || member.disabled) return back(c, 'Choose an active member who is not a manager.', 'error');
  // A new manager gets a manager-strength PIN, set now and passed on privately.
  const chosen = newPin(form, true);
  if ('problem' in chosen) return back(c, chosen.problem, 'error');
  const evidence = await familyEvidence(c, { action: 'profile.manager.add', entityType: 'user', entityId: member.id,
    detail: { login_account_id: current.accountId, ...(revoked.ids.length ? { revoked_session_ids: revoked.ids } : {}) } });
  await c.env.DB.batch([
    ...found.guards,
    c.env.DB.prepare('UPDATE users SET can_manage_profiles = 1 WHERE id = ? AND can_manage_profiles = 0 AND disabled_at IS NULL').bind(member.id),
    abortIf(c.env, 'changes() <> 1'),
    await setPinStatement(c.env, member.id, chosen.pin),
    ...revoked.statements, evidence.write, evidence.guard,
  ]);
  return back(c, `${member.name} is now a manager. They should make their own recovery codes.`);
});

// ── Site administrators: enrolment and activation ────────────────────────────

subAccounts.use('/setup', requirePermission('users:manage'));
subAccounts.use('/setup/*', requirePermission('users:manage'));

/** A page policy a sub-account member may not own: shared with a role or everyone. */
const OPEN_SHARED_PAGES = `SELECT 1 FROM page_access_policies acl JOIN users u ON u.id = acl.owner_id
  WHERE u.login_account_id = ? AND (acl.mode % 100 <> 0 OR acl.group_role IS NOT NULL)`;

interface AccountRow { id: number; email: string; login_mode: string; disabled: number; members: number; managers: number; managers_with_pin: number }

subAccounts.get('/setup', async (c) => {
  const flash = message(await readNotice(c), 'flash') + message(await readNotice(c, 'error'), 'error');
  const keyringWarning = pinKeyVersions(c.env).length ? '' : message(KEYRING_WARNING, 'error');
  const ready = await familySchemaReady(c.env);
  const { results } = await c.env.DB.prepare(`SELECT a.id, a.email, a.login_mode, a.disabled_at IS NOT NULL AS disabled,
      COUNT(u.id) AS members, SUM(u.can_manage_profiles) AS managers,
      SUM(u.can_manage_profiles AND EXISTS (SELECT 1 FROM profile_pins p WHERE p.user_id = u.id)) AS managers_with_pin
    FROM login_accounts a JOIN users u ON u.login_account_id = a.id
    GROUP BY a.id HAVING a.login_mode = 'profiles' OR SUM(u.can_manage_profiles) > 0 ORDER BY a.email`).all<AccountRow>();
  const rows = results.map((account) => `<li class="border-b border-gray-100 py-3"><div class="font-semibold text-gray-900">${escHtml(account.email)}</div>
    <div class="text-xs text-gray-500">${account.login_mode === 'profiles' ? 'Sub-accounts active' : 'Waiting for activation'} · ${account.members} member(s) ·
      ${account.managers_with_pin}/${account.managers} manager(s) with a PIN${account.disabled ? ' · Disabled' : ''}</div>
    ${account.login_mode === 'individual' ? `<form method="post" action="/admin/sub-accounts/setup/${account.id}/activate" class="mt-2"><button class="${SMALL}"${account.managers_with_pin ? '' : ' disabled'}>Activate sub-accounts</button></form>` : ''}</li>`).join('');
  return page(c, 'Sub-account setup', `${flash}${keyringWarning}${ready ? '' : '<p class="mt-4 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">This database predates login accounts. Run the fresh-database cutover before enrolling managers.</p>'}
    <ul class="mt-4">${rows || '<li class="py-3 text-sm text-gray-600">No shared logins yet.</li>'}</ul>
    <h2 class="mt-6 text-lg font-semibold text-gray-900">Enrol the first manager</h2>
    <p data-explanation class="mt-1 text-sm text-gray-600">A team can share one email and sign-in. Each person chooses their own sub-account and enters a private PIN. Staff and administrators keep their existing roles. New members get only the roles you assign to them.</p>
    <p data-explanation class="mt-1 text-sm text-gray-600">Verify the first manager and enter their user ID. They must set a PIN under <a class="text-indigo-700 underline" href="/admin/sub-accounts">Sub-accounts</a> and save their recovery codes. Activate sub-accounts before sharing the login. Activation signs everyone out.</p>
    <form method="post" action="/admin/sub-accounts/setup/enroll" class="mt-2 flex max-w-sm flex-col gap-3">
      <label class="flex flex-col gap-1 text-sm font-medium text-gray-700">User ID<input name="user_id" inputmode="numeric" required class="${INPUT}"></label>
      <button class="${BUTTON}">Enrol as sub-account manager</button></form>`);
});

subAccounts.post('/setup/enroll', async (c) => {
  const to = '/admin/sub-accounts/setup';
  const userId = Number((await c.req.parseBody()).user_id);
  if (!Number.isSafeInteger(userId) || userId <= 0) return back(c, 'Enter a user ID.', 'error', to);
  if (!await familySchemaReady(c.env)) return back(c, 'Run the fresh-database cutover before enrolling managers.', 'error', to);
  const user = await c.env.DB.prepare(`SELECT u.id, u.role, u.login_account_id FROM users u JOIN login_accounts a ON a.id = u.login_account_id
    WHERE u.id = ? AND u.disabled_at IS NULL AND a.disabled_at IS NULL AND a.login_mode = 'individual' AND u.can_manage_profiles = 0
      AND (SELECT COUNT(*) FROM users other WHERE other.login_account_id = a.id) = 1`).bind(userId)
    .first<{ id: number; role: string; login_account_id: number }>();
  if (!user) return back(c, 'Choose an active user who signs in alone and is not enrolled yet.', 'error', to);
  const authority = await captureAccessAuthorization(c.env, c.get('user'), 'users:manage');
  if (!authority.allowed) return c.text('Forbidden', 403);
  if (!knownRoles(user.role, authority.roleMap)) {
    return back(c, 'This user has a missing or unknown role. Check their roles first.', 'error', to);
  }
  if (!authority.admin && !memberRoleAllowed(user.role, assignableRoles(c.env, authority.roleMap))) {
    return back(c, 'Only a site administrator can enrol a manager with staff permissions.', 'error', to);
  }
  const evidence = await familyEvidence(c, { action: 'profile.enroll', entityType: 'user', entityId: user.id, detail: { login_account_id: user.login_account_id } });
  await c.env.DB.batch([
    authority.guard(),
    abortIf(c.env, '(SELECT COUNT(*) FROM users WHERE login_account_id = ?) <> 1', [user.login_account_id]),
    c.env.DB.prepare(`UPDATE users SET can_manage_profiles = 1 WHERE id = ? AND role = ? AND can_manage_profiles = 0
      AND login_account_id = ? AND disabled_at IS NULL`).bind(user.id, user.role, user.login_account_id),
    abortIf(c.env, 'changes() <> 1'),
    abortIf(c.env, "NOT EXISTS (SELECT 1 FROM login_accounts WHERE id = ? AND login_mode = 'individual' AND disabled_at IS NULL)", [user.login_account_id]),
    evidence.write, evidence.guard,
  ]);
  if (user.id === Number(c.get('user').sub)) return c.redirect('/admin/sub-accounts', 303);
  return back(c, 'Enrolled. The manager can now set their PIN at /admin/sub-accounts.', 'flash', to);
});

subAccounts.post('/setup/:id/activate', async (c) => {
  const to = '/admin/sub-accounts/setup';
  const accountId = Number(c.req.param('id'));
  const authority = await captureAccessAuthorization(c.env, c.get('user'), 'users:manage');
  if (!authority.allowed) return c.text('Forbidden', 403);
  const versions = pinKeyVersions(c.env);
  if (!versions.length) return back(c, KEYRING_WARNING, 'error', to);
  const managerWithKey = `SELECT 1 FROM users u JOIN profile_pins p ON p.user_id = u.id
    WHERE u.login_account_id = ? AND u.can_manage_profiles = 1 AND u.disabled_at IS NULL
    AND p.key_version IN (SELECT value FROM json_each(?))`;
  const managerParams = [accountId, JSON.stringify(versions)];
  const ready = await c.env.DB.prepare(`SELECT 1 FROM login_accounts WHERE id = ? AND login_mode = 'individual' AND disabled_at IS NULL
    AND EXISTS (${managerWithKey})`).bind(accountId, ...managerParams).first();
  if (!ready || !await familySchemaReady(c.env)) return back(c, 'This login needs an active manager with a PIN and its matching key version.', 'error', to);
  const { results: users } = await c.env.DB.prepare('SELECT id, role, can_manage_profiles FROM users WHERE login_account_id = ?')
    .bind(accountId).all<Pick<Member, 'id' | 'role' | 'can_manage_profiles'>>();
  const roles = assignableRoles(c.env, authority.roleMap);
  for (const user of users) {
    if (memberRoleAllowed(user.role, roles)) continue;
    if (!user.can_manage_profiles || !knownRoles(user.role, authority.roleMap)) {
      return back(c, 'Check member roles before activating sub-accounts.', 'error', to);
    }
    if (!authority.admin) return back(c, 'Only a site administrator can activate a login with staff permissions.', 'error', to);
  }
  if (await c.env.DB.prepare(OPEN_SHARED_PAGES).bind(accountId).first()) {
    return back(c, 'A user of this login owns a page shared with a role or everyone. Make it private (mode 600, no group) first.', 'error', to);
  }
  // Every earlier session ends with the switch, so none can bypass the chooser.
  const revoked = await sessionRevocation(c.env, 'account', accountId);
  const evidence = await familyEvidence(c, { action: 'profile.activate', entityType: 'login_account', entityId: accountId,
    detail: revoked.ids.length ? { revoked_session_ids: revoked.ids } : {} });
  await c.env.DB.batch([
    authority.guard(),
    abortIf(c.env, `(SELECT COUNT(*) FROM users WHERE login_account_id = ?) <> ?
      OR EXISTS (SELECT id, role, can_manage_profiles FROM users WHERE login_account_id = ? EXCEPT
        SELECT json_extract(value, '$.id'), json_extract(value, '$.role'), json_extract(value, '$.can_manage_profiles') FROM json_each(?))`,
    [accountId, users.length, accountId, JSON.stringify(users)]),
    c.env.DB.prepare(`UPDATE login_accounts SET login_mode = 'profiles', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND login_mode = 'individual' AND disabled_at IS NULL`).bind(accountId),
    abortIf(c.env, 'changes() <> 1'),
    abortIf(c.env, `NOT EXISTS (${managerWithKey})`, managerParams),
    abortIf(c.env, `EXISTS (${OPEN_SHARED_PAGES})`, [accountId]),
    ...revoked.statements, evidence.write, evidence.guard,
  ]);
  if (revoked.ids.includes(Number(c.get('user').sid))) {
    clearAuthCookie(c, accessCookieName);
    clearAuthCookie(c, refreshCookieName);
    return c.redirect('/auth/login', 303);
  }
  return back(c, 'Sub-accounts are active. Each member now selects their name and enters their PIN after signing in.', 'flash', to);
});

export const profilesRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();
profilesRoutes.route('/sub-accounts', subAccounts);

// Preserve signed notices on bookmarks and the method and body of old forms.
// The destination handles authorization and all mutations.
profilesRoutes.on(['GET', 'POST'], ['/family', '/family/*', '/sub-accounts/accounts', '/sub-accounts/accounts/*'], (c) => {
  const { pathname, search } = new URL(c.req.url);
  const suffix = pathname.replace(/^\/admin\/(?:family|sub-accounts)/, '').replace(/^\/accounts(?=\/|$)/, '/setup');
  return c.redirect(`/admin/sub-accounts${suffix}${search}`, c.req.method === 'POST' ? 307 : 302);
});
