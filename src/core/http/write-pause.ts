// Write pause for planned maintenance, such as copying the private database
// to a new schema. While WRITE_PAUSE is "true", nothing writes to the
// database: every request except static assets gets 503, scheduled work is
// skipped, and queued jobs are retried later instead of run.
//
// Reads pause too. Authenticated reads write audit events and refresh
// sessions, so a read during the copy could be lost from the destination.

import type { Env } from '../../types';

/** How long clients and the queue wait before retrying, in seconds. */
export const WRITE_PAUSE_RETRY_SECONDS = 300;

export function writesPaused(env: Pick<Env, 'WRITE_PAUSE'>): boolean {
  return (env.WRITE_PAUSE ?? '').trim().toLowerCase() === 'true';
}

/** Static files carry no tenant data and write nothing. */
export function pauseExempt(path: string): boolean {
  return path.startsWith('/assets/') || path.startsWith('/views/');
}

export function writePausedResponse(): Response {
  return new Response('The CMS is paused for maintenance. Please try again in a few minutes.', {
    status: 503,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Retry-After': String(WRITE_PAUSE_RETRY_SECONDS),
      'Cache-Control': 'no-store',
    },
  });
}
