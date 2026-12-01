import { expect, it } from 'vitest';

// tools/isolate-tests.mjs denies outbound network to the whole test runtime,
// so a test that forgets to stub a provider gets a refusal instead of calling it.
it('refuses an unstubbed outbound request from the test runtime', async () => {
  const response = await fetch('https://id.eventuai.com/oauth/userinfo');
  expect(response.status).toBe(502);
  expect(response.headers.get('x-test-isolation')).toBe('blocked');
  expect(await response.text()).toContain('blocked by test isolation');
});
