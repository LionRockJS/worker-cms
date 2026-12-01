// Plugin registration form parsing: URL, config and view-source checks shared
// by the Plugins screen and settings import. Kept out of routes/ so services
// can use it without importing the routers.

import type { PluginViewSource } from './local-views';
import type { PluginInput } from './store';
import { str, num } from '../../core/http/forms';

/**
 * Best-effort SSRF guard: rejects hostnames that are literally a private,
 * loopback, link-local (incl. cloud metadata 169.254.169.254), CGNAT, or
 * .internal address. The CMS issues server-side requests to plugin URLs and
 * forwards the signed-in user summary + the plugin secret, so a registered URL
 * must not be able to point those at internal infrastructure. This does not
 * defend against DNS rebinding or a public hostname that resolves to a private
 * IP — it only blocks the obvious literals.
 */
/** IPv4 ranges a plugin may not live in: this host, private, shared, link-local and metadata, benchmarking, multicast, reserved. */
function privateIpv4(bytes: number[]): boolean {
  const [a, b] = bytes;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
    || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && bytes[2] === 0) || (a === 198 && (b === 18 || b === 19));
}

/** The 16 bytes of an IPv6 literal, or null. WHATWG URL has already canonicalized it. */
function ipv6Bytes(host: string): number[] | null {
  if (!host.includes(':')) return null;
  let text = host;
  const dotted = text.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    const v4 = dotted[2].split('.').map(Number);
    text = `${dotted[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const [head, tail = ''] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = 8 - left.length - right.length;
  if ((!text.includes('::') && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...Array(text.includes('::') ? missing : 0).fill('0'), ...right];
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.flatMap(group => [parseInt(group, 16) >> 8, parseInt(group, 16) & 0xff]);
}

/** Whether a URL hostname is loopback, private, link-local, reserved or otherwise not a public plugin host (A.8.20). */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) return privateIpv4(v4.slice(1).map(Number));
  const v6 = ipv6Bytes(host);
  if (!v6) return false;
  const zeros = (from: number, to: number) => v6.slice(from, to).every(byte => byte === 0);
  if (zeros(0, 16) || (zeros(0, 15) && v6[15] === 1)) return true;           // :: and ::1
  if ((v6[0] & 0xfe) === 0xfc || (v6[0] === 0xfe && (v6[1] & 0xc0) === 0x80) || v6[0] === 0xff) return true; // ULA, link-local, multicast
  // IPv4 carried inside IPv6: mapped ::ffff:0:0/96, compatible ::/96, NAT64 64:ff9b::/96, 6to4 2002::/16.
  if (zeros(0, 10) && ((v6[10] === 0xff && v6[11] === 0xff) || (v6[10] === 0 && v6[11] === 0))) return privateIpv4(v6.slice(12));
  if (v6[0] === 0x00 && v6[1] === 0x64 && v6[2] === 0xff && v6[3] === 0x9b && zeros(4, 12)) return privateIpv4(v6.slice(12));
  if (v6[0] === 0x20 && v6[1] === 0x02) return privateIpv4(v6.slice(2, 6));
  return false;
}

/** Normalizes + validates a plugin base URL. Returns [normalized, error]. */
export function normalizeUrl(raw: string): [string, string | null] {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return [trimmed, 'Enter a valid URL.'];
  }
  // localhost over http stays allowed for local development against a plugin
  // Worker on another port; every other host must be HTTPS and non-private.
  if (parsed.protocol === 'http:' && parsed.hostname === 'localhost') {
    return [trimmed, null];
  }
  if (parsed.protocol !== 'https:') {
    return [trimmed, 'URL must be HTTPS (http is allowed only for localhost).'];
  }
  if (isPrivateHost(parsed.hostname)) {
    return [trimmed, 'URL must not point to a private, loopback, or internal host.'];
  }
  return [trimmed, null];
}

/** Validates optional config JSON. Returns [stored, error]. */
function normalizeConfig(raw: string): [string | null, string | null] {
  const trimmed = raw.trim();
  if (!trimmed) return [null, null];
  try {
    JSON.parse(trimmed);
    return [trimmed, null];
  } catch {
    return [trimmed, 'Config must be valid JSON (or left blank).'];
  }
}

export function readForm(form: FormData, bucketAvailable: boolean, localAvailable: boolean): { input: PluginInput | null; error: string | null; raw: { label: string; url: string; enabled: boolean; sortOrder: number; config: string; trustedUi?: boolean; viewSource: PluginViewSource } } {
  const label = str(form.get('label'));
  const [url, urlError] = normalizeUrl(str(form.get('url')));
  const enabled = form.get('enabled') != null;
  const sortOrder = num(form.get('sort_order'), 0);
  let [config, configError] = normalizeConfig(str(form.get('config')));
  const viewSource: PluginViewSource = form.get('view_source') === 'local' ? 'local' : form.get('view_source') === 'bucket' ? 'bucket' : 'host';
  if (viewSource === 'bucket' && !bucketAvailable) configError = 'Configure the PLUGIN_VIEWS_BUCKET binding before selecting Bucket.';
  if (viewSource === 'local' && !localAvailable) configError = 'Set PLUGIN_VIEWS_DIR in the self-hosted server .env and restart before selecting Local files.';
  if (form.has('view_source') && !['host', 'bucket', 'local'].includes(str(form.get('view_source')))) configError = 'Invalid view source.';
  if (!configError) {
    const settings = { ...JSON.parse(config || '{}'), cmsTrustedUi: form.get('trusted_ui') === '1' };
    if (viewSource !== 'host') settings.cmsViewSource = viewSource;
    else delete settings.cmsViewSource;
    config = JSON.stringify(settings);
  }
  const raw = { label, url, enabled, sortOrder, viewSource, trustedUi: form.get('trusted_ui') === '1', config: str(form.get('config')) };

  const error = urlError ?? configError;
  if (error) return { input: null, error, raw };
  return { input: { label, url, enabled, config, sort_order: sortOrder }, error: null, raw };
}
