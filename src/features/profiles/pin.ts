import type { Env } from '../../types';
import { memberPinKey, parseKeyring } from '../../core/compliance/field-crypto/keyring';

export const MEMBER_PIN_MIN = 4;
export const MANAGER_PIN_MIN = 6;
export const PIN_MAX = 12;
/** Failures allowed before each further attempt waits. */
export const FREE_ATTEMPTS = 5;
export const FIRST_DELAY_SECONDS = 30;
export const MAX_DELAY_SECONDS = 15 * 60;
/** Consecutive failures that alert the family's managers. */
export const ALERT_ATTEMPTS = 10;
/** How long a PIN entered in this session counts as fresh verification. */
export const FRESH_VERIFICATION_SECONDS = 5 * 60;

export type PinProblem = 'pin_not_digits' | 'pin_too_short' | 'pin_too_long' | 'pin_too_simple';

/** Why a new PIN is not acceptable, or null. Managers need 6+ digits with no
 * run (123456, 987654) and not one repeated digit. */
export function pinProblem(pin: string, manager: boolean): PinProblem | null {
  if (!/^\d+$/.test(pin)) return 'pin_not_digits';
  if (pin.length < (manager ? MANAGER_PIN_MIN : MEMBER_PIN_MIN)) return 'pin_too_short';
  if (pin.length > PIN_MAX) return 'pin_too_long';
  if (manager) {
    const steps = [...pin].slice(1).map((digit, i) => Number(digit) - Number(pin[i]));
    if (steps.every((step) => step === 0) || steps.every((step) => step === 1) || steps.every((step) => step === -1)) return 'pin_too_simple';
  }
  return null;
}

/** Seconds a member waits before the next attempt after `failures` wrong PINs:
 * none for the first five, then 30 seconds doubling to 15 minutes. Never a lock. */
export function retryDelaySeconds(failures: number): number {
  if (failures < FREE_ATTEMPTS) return 0;
  return Math.min(MAX_DELAY_SECONDS, FIRST_DELAY_SECONDS * 2 ** (failures - FREE_ATTEMPTS));
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** HMAC of a secret bound to one member and purpose, under the current or a named key version. */
async function digest(env: Env, purpose: 'pin' | 'recovery', userId: number, secret: string, version?: number) {
  const keyring = parseKeyring(env.PII_KEYRING);
  const keyVersion = version ?? keyring.idx.current;
  const key = await memberPinKey(keyring, keyVersion);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${purpose}|${userId}|${secret}`));
  return { hash: hex(mac), keyVersion };
}

export function hashPin(env: Env, userId: number, pin: string, version?: number) {
  return digest(env, 'pin', userId, pin, version);
}

/** Recovery codes are compared case- and separator-insensitively. */
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, '');
}

export function hashRecoveryCode(env: Env, userId: number, code: string, version?: number) {
  return digest(env, 'recovery', userId, normalizeRecoveryCode(code), version);
}

/** Ten codes of 10 characters from an alphabet without look-alikes, shown once. */
export function newRecoveryCodes(count = 10): string[] {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32
  const alphabetLength = alphabet.length;
  const maxUnbiased = Math.floor(256 / alphabetLength) * alphabetLength;
  return Array.from({ length: count }, () => {
    let code = '';
    while (code.length < 10) {
      const byte = crypto.getRandomValues(new Uint8Array(1))[0];
      if (byte >= maxUnbiased) continue;
      code += alphabet[byte % alphabetLength];
    }
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  });
}

/** Constant-time comparison of two hex digests of equal length. */
export function sameDigest(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
