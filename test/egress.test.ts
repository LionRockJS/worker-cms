import { describe, expect, it } from 'vitest';
import { isPrivateHost, normalizeUrl } from '../src/features/plugins/registration-form';
import { urlFetcher } from '../src/features/plugins/registry';

// G4 (A.8.20): plugin destinations must be public hosts, however the address is spelled.
const host = (url: string) => new URL(url).hostname;

describe('plugin destination checks', () => {
  it.each([
    'https://localhost/', 'https://localhost./', 'https://api.localhost/', 'https://metadata.internal/',
    'https://127.0.0.1/', 'https://127.1/', 'https://2130706433/', 'https://0x7f.0.0.1/', 'https://0.0.0.0/',
    'https://10.1.2.3/', 'https://172.20.0.1/', 'https://192.168.1.1/', 'https://169.254.169.254/', 'https://100.100.1.1/',
    'https://198.18.0.1/', 'https://224.0.0.1/', 'https://255.255.255.255/',
    'https://[::1]/', 'https://[::]/', 'https://[fd00::1]/', 'https://[fe80::1]/', 'https://[ff02::1]/',
    'https://[::ffff:127.0.0.1]/', 'https://[::ffff:169.254.169.254]/', 'https://[::127.0.0.1]/',
    'https://[64:ff9b::7f00:1]/', 'https://[2002:7f00:1::]/', 'https://[2002:c0a8:101::1]/',
  ])('refuses %s', (url) => {
    expect(isPrivateHost(host(url))).toBe(true);
    expect(normalizeUrl(url)[1]).not.toBeNull();
  });

  it.each(['https://plugins.example.com/', 'https://8.8.8.8/', 'https://[2606:4700::1111]/', 'https://[64:ff9b::808:808]/'])('accepts %s', (url) => {
    expect(isPrivateHost(host(url))).toBe(false);
    expect(normalizeUrl(url)[1]).toBeNull();
  });

  it('allows plain http only for localhost development', () => {
    expect(normalizeUrl('http://localhost:8788')[1]).toBeNull();
    expect(normalizeUrl('http://plugins.example.com')[1]).toMatch(/HTTPS/);
  });
});

it('refuses at call time a plugin URL stored without passing registration', async () => {
  // A row written by import or direct SQL is checked again before any request leaves.
  await expect(urlFetcher('https://169.254.169.254').fetch('https://plugin/__plugin/manifest')).rejects.toThrow('not an allowed destination');
  await expect(urlFetcher('https://[::ffff:7f00:1]').fetch('https://plugin/__plugin/manifest')).rejects.toThrow('not an allowed destination');
  // A public one goes out (and meets the test runtime's own outbound block).
  expect((await urlFetcher('https://plugins.example.com').fetch('https://plugin/__plugin/manifest')).headers.get('x-test-isolation')).toBe('blocked');
});
