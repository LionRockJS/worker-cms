// The forms behind the credits panels this feature contributes to screens it
// does not own: the profile page (core) and the users admin (users-roles).
//
// The handlers live here, with the engine, so neither of those screens imports
// the credit service. Dropping this feature takes the routes with it; the
// panels themselves disappear with the props (see ../extensions.ts), so
// nothing is left posting to a 404.
//
// ORDERING: feature routers mount in registry order and credits sorts before
// users-roles, so '/users/shared-credits' is matched here before the users
// admin can read 'shared-credits' as a user id. Each route carries its own
// permission guard — the users admin's users:manage middleware belongs to that
// router and never runs for these.

import { Hono } from 'hono';
import { notice } from '../../../core/http/notice';
import type { Env, Variables } from '../../../types';
import { mutateCreditAdministration,CreditAdministrationUnavailableError } from '../admin-mutation';
import { requirePermission } from '../../../core/auth/access/guards';
import { requireAdminFormToken } from '../../../core/http/admin-form-token';
import {
  PROFILE_DONATE_PATH,
  PROFILE_TRANSFER_PATH,
  SHARED_POOL_ADJUST_PATH,
} from '../paths';
import {
  asCreditCurrency,
  currencyLabel,
} from '../service';
import type { CreditCurrency } from '../currencies';

export const creditPanelRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();
creditPanelRoutes.onError((error,c)=>{if(error instanceof CreditAdministrationUnavailableError)return c.json({error:'credit_administration_unavailable'},503,{'Cache-Control':'no-store'});throw error;});

/** Amount, note and wallet as every credits form submits them. Each panel
 *  posts a hidden `currency`; anything unrecognised falls back to 'credit',
 *  so a tampered field can only ever act on the ordinary wallet. */
function creditForm(form: FormData): { amount: number; note: string; currency: CreditCurrency } {
  return {
    amount: Math.trunc(Number(form.get('amount'))),
    note: String(form.get('note') ?? '').trim().slice(0, 300),
    currency: asCreditCurrency(form.get('currency')),
  };
}

// ── Profile panel ─────────────────────────────────────────────────────────────

// Send credits to another user. Recipients are looked up by email and must be
// a different, non-admin user (admins manage credits via the users admin, not
// by receiving transfers). The move is atomic and overdraft-guarded in
// the guarded administration service — a balance can never go below zero.
creditPanelRoutes.post(PROFILE_TRANSFER_PATH, async (c) => {
  const back = '/admin/profile';
  const form = await c.req.formData();
  const email = String(form.get('recipient') ?? '').trim().toLowerCase();
  const { amount, note, currency } = creditForm(form);
  const money = currencyLabel(currency);

  if (!email) return c.redirect(`${back}?${await notice(c, 'Enter the recipient email', 'error')}`);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return c.redirect(`${back}?${await notice(c, 'Enter a positive amount', 'error')}`);
  }

  const result = await mutateCreditAdministration(c, {operation:'transfer', recipientEmail:email, amount, currency, note:note||undefined});
  if (!result.ok) {
    if(result.error==='unknown_user')return c.redirect(`${back}?${await notice(c, 'No user with that email', 'error')}`);
    if(result.error==='self_recipient')return c.redirect(`${back}?${await notice(c, 'You cannot send credits to yourself', 'error')}`);
    if(result.error==='admin_recipient')return c.redirect(`${back}?${await notice(c, `An administrator cannot receive ${money}`, 'error')}`);
    return c.redirect(result.error === 'insufficient_credits'
      ? `${back}?${await notice(c, `Not enough ${money} (balance ${result.balance})`, 'error')}`
      : `${back}?${await notice(c, 'Transfer failed', 'error')}`);
  }

  return c.redirect(`${back}?${await notice(c, `Sent ${amount} ${money} to ${result.recipientEmail}`)}`);
});

// Donate credits from your OWN balance into the shared pool. The pool is for
// all users (it covers charged actions when someone's balance runs out), so
// there is no recipient to pick and no permission needed — the donation is
// overdraft-guarded like any spend and ledger-audited on both sides
// ('shared:donate'). Moving credits OUT of the pool to a user is the
// privileged direction, gated by 'credits:share' below.
creditPanelRoutes.post(PROFILE_DONATE_PATH, async (c) => {
  const back = '/admin/profile';
  const { amount, note, currency } = creditForm(await c.req.formData());
  const money = currencyLabel(currency);

  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return c.redirect(`${back}?${await notice(c, 'Enter a positive amount', 'error')}`);
  }

  const result = await mutateCreditAdministration(c, {operation:'donate', amount, currency, note:note||undefined});
  if (!result.ok) {
    return c.redirect(result.error === 'insufficient_credits'
      ? `${back}?${await notice(c, `Not enough ${money} (balance ${result.balance})`, 'error')}`
      : `${back}?${await notice(c, 'Donation failed', 'error')}`);
  }

  return c.redirect(`${back}?${await notice(c, `Moved ${amount} ${money} into the shared pool`)}`);
});

// ── Users-admin panel ─────────────────────────────────────────────────────────

// Top up or draw down the shared pool itself. Gated on users:manage: the pool
// covers spends users can't afford themselves; users holding 'credits:share'
// can move pool credits to a user from the user's edit screen.
creditPanelRoutes.post(SHARED_POOL_ADJUST_PATH, requirePermission('users:manage'), requireAdminFormToken, async (c) => {
  const back = '/admin/users';
  const { amount, note, currency } = creditForm(await c.req.formData());
  const money = currencyLabel(currency);
  if (!Number.isSafeInteger(amount) || amount === 0) {
    return c.redirect(`${back}?${await notice(c, 'Enter a non-zero amount', 'error')}`);
  }
  if (!note) {
    return c.redirect(`${back}?${await notice(c, 'A note is required for credit adjustments', 'error')}`);
  }

  const result = await mutateCreditAdministration(c, {operation:'adjust-pool', amount, currency, note});
  if (!result.ok) {
    return c.redirect(`${back}?${await notice(c, `Cannot deduct below zero (pool balance ${result.balance})`, 'error')}`);
  }

  return c.redirect(`${back}?${await notice(c, `Shared pool updated: ${result.balanceAfter} ${money}`)}`);
});

// Grant credits from the shared pool to this user — the privileged direction
// of the pool (users donate INTO it from their profile, but only holders of
// 'credits:share' may move pool credits to a user). The credits:share
// permission alone is enough: the role that distributes pool credits need not
// manage users.
creditPanelRoutes.post('/users/:id/credits/shared', requirePermission('credits:share'), requireAdminFormToken, async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isSafeInteger(id) || id <= 0) return c.notFound();
  const back = `/admin/users/${id}/edit`;

  const { amount, note, currency } = creditForm(await c.req.formData());
  const money = currencyLabel(currency);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return c.redirect(`${back}?${await notice(c, 'Enter a positive amount', 'error')}`);
  }

  const result = await mutateCreditAdministration(c, {operation:'share', amount, currency, note:note||undefined, userId:id});
  if (!result.ok) {
    return result.error === 'unknown_user'
      ? c.notFound()
      : c.redirect(`${back}?${await notice(c, `Not enough shared ${money} (pool balance ${result.balance})`, 'error')}`);
  }

  return c.redirect(`${back}?${await notice(c, `Granted ${amount} shared ${money} (balance ${result.recipientBalance})`)}`);
});

// Grant or deduct credits with a mandatory note. Deductions use the same
// overdraft guard as spends — a balance can never be adjusted below zero.
creditPanelRoutes.post('/users/:id/credits', requirePermission('users:manage'), requireAdminFormToken, async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isSafeInteger(id) || id <= 0) return c.notFound();

  const back = `/admin/users/${id}/edit`;
  const { amount, note, currency } = creditForm(await c.req.formData());
  const money = currencyLabel(currency);
  if (!Number.isSafeInteger(amount) || amount === 0) {
    return c.redirect(`${back}?${await notice(c, 'Enter a non-zero amount', 'error')}`);
  }
  if (!note) {
    return c.redirect(`${back}?${await notice(c, 'A note is required for credit adjustments', 'error')}`);
  }

  const result = await mutateCreditAdministration(c, {operation:'adjust-user', amount, currency, note, userId:id});
  if (!result.ok) {
    if(result.error==='unknown_user')return c.notFound();
    return c.redirect(result.error === 'insufficient_credits'
      ? `${back}?${await notice(c, `Cannot deduct below zero (balance ${result.balance})`, 'error')}`
      : `${back}?${await notice(c, 'User not found', 'error')}`);
  }

  return c.redirect(`${back}?${await notice(c, `Balance updated: ${result.balanceAfter} ${money}`)}`);
});
