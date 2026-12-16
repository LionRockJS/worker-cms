import type { Env } from '../../../types';

function validContact(contact: string): boolean {
  if (/\s|[\x00-\x1f\x7f]|%0[ad]/i.test(contact)) return false;
  if (/^mailto:[^@?#]+@[^@?#]+$/i.test(contact)) return true;
  if (!/^https:\/\//i.test(contact) || !URL.canParse(contact)) return false;
  const url = new URL(contact);
  return !url.username && !url.password;
}

// RFC 9116. Never advertise a stale contact or cache a response beyond expiry.
export function securityTxt(env: Pick<Env, 'SECURITY_TXT_CONTACT' | 'SECURITY_TXT_EXPIRES'>): Response {
  const contact = env.SECURITY_TXT_CONTACT?.trim() ?? '';
  const expires = env.SECURITY_TXT_EXPIRES?.trim() ?? '';
  const headers = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' };
  const date = new Date(expires);
  if (!validContact(contact) || !(date.getTime() > Date.now()) ||
      date.toISOString().replace('.000Z', 'Z') !== expires) {
    return new Response('Not Found', { status: 404, headers });
  }
  return new Response(`Contact: ${contact}\nExpires: ${expires}\n`, { headers });
}
