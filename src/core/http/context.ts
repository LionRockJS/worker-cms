// Shared Hono context type for the admin routes.

import type { Context } from 'hono';
import type { Env, Variables } from '../../types';
import { num } from './forms';

export type AppContext = Context<{ Bindings: Env; Variables: Variables }>;

export function userIdFromContext(c: { get: (key: 'user') => { sub: string | number } }): number {
  return num(c.get('user').sub, 0);
}
