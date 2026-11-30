import type { Lect } from './lect/model';
import { normalizeLect } from './lect/storage';

export function withDraftMetadata(lect: Lect, modifier: number): Lect {
  return {
    ...normalizeLect(lect),
    _modifier: modifier,
    _updated_at: new Date().toISOString(),
  };
}
