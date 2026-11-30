/** Cloudflare supplies the connecting IP. Never trust X-Forwarded-For. */
export function connectingIp(headers: Headers): string | null {
  return headers.get('CF-Connecting-IP');
}
