import { describe, expect, it } from 'vitest';
import vectors from './vectors/protocol.json';
import { blueprintToLect } from '../src/core/pages/lect/blueprint';
import { mergeLects } from '../src/core/pages/lect/storage';

// Appendix A, pinned by tools/protocol-vectors.mjs.
const { blueprint, seeded, merges } = vectors.core;

describe('CMS core protocol test vectors', () => {
  it('seeds a lect from a blueprint', () => {
    expect(blueprintToLect('event', { event: blueprint }, 'mis')).toEqual(seeded);
  });

  it.each(merges as Array<{ case: string; stored: object; incoming: object; result: object }>)('$case', ({ stored, incoming, result }) => {
    expect(mergeLects(stored as never, incoming as never)).toEqual(result);
  });
});
