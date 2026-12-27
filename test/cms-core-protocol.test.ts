import { describe, expect, it } from 'vitest';
import protocol from '../docs/cms-core-protocol.md?raw';
import { blueprintToLect } from '../src/core/pages/lect/blueprint';
import { mergeLects } from '../src/core/pages/lect/storage';

// The test vectors in docs/cms-core-protocol.md, appendix A, are normative for
// other implementations, so this CMS has to give the same results.

const appendix = protocol.slice(protocol.indexOf('## Appendix A'), protocol.indexOf('## Appendix B'));
const [blueprint, seeded, merges] = [...appendix.matchAll(/```json\n([\s\S]*?)```/g)].map(match => JSON.parse(match[1]));

describe('CMS core protocol test vectors', () => {
  it('seeds a lect from a blueprint', () => {
    expect(blueprintToLect('event', { event: blueprint }, 'mis')).toEqual(seeded);
  });

  it.each(merges as Array<{ case: string; stored: object; incoming: object; result: object }>)('$case', ({ stored, incoming, result }) => {
    expect(mergeLects(stored as never, incoming as never)).toEqual(result);
  });
});
