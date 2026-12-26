// SQL conditions for "this text contains the term". A space or % in a term
// stands for any characters, and A-Z match in either case.
//
// D1 refuses LIKE and GLOB patterns over 50 bytes, which a term of a few
// Chinese characters can reach. A longer term is compared word by word instead.

import { chineseSearchPattern, chineseVariants, type SearchPattern } from './chinese';

const MAX_PATTERN_BYTES = 50;

export interface TextMatch {
  /** The condition on `value`, an SQL expression. Bind the parameters of `value` first, then `params`. */
  sql(value: string): string;
  params: unknown[];
}

const fits = ({ pattern }: SearchPattern) => new TextEncoder().encode(pattern).length <= MAX_PATTERN_BYTES;
const likePattern = (term: string): SearchPattern => ({ operator: 'LIKE', pattern: `%${term.replaceAll(' ', '%')}%` });

/** Matches traditional, simplified and regional Chinese characters with each other. */
export async function textMatch(term: string): Promise<TextMatch> {
  const pattern = await chineseSearchPattern(term);
  if (fits(pattern)) return patternMatch(pattern);
  let start = [...term].slice(0, MAX_PATTERN_BYTES);
  let startPattern = await chineseSearchPattern(start.join(''));
  while (!fits(startPattern)) {
    start = start.slice(0, -1);
    startPattern = await chineseSearchPattern(start.join(''));
  }
  return wordMatch(term, startPattern, await chineseVariants(term));
}

/** Matches Chinese characters only as they are written. */
export function plainTextMatch(term: string): TextMatch {
  const pattern = likePattern(term);
  if (fits(pattern)) return patternMatch(pattern);
  const start = [...term].slice(0, MAX_PATTERN_BYTES);
  while (!fits(likePattern(start.join('')))) start.pop();
  return wordMatch(term, likePattern(start.join('')), new Map());
}

function patternMatch({ operator, pattern }: SearchPattern): TextMatch {
  return { sql: (value) => `${value} ${operator} ?`, params: [pattern] };
}

/**
 * Finds the words of a term one after the other. `start` is a pattern for the
 * beginning of the term: it rules out most rows before the slower steps.
 */
function wordMatch(term: string, start: SearchPattern, variants: Map<string, string>): TextMatch {
  const words = [...term].map((char) => variants.get(char) ?? char).join('')
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase()).split(/[ %]+/).filter(Boolean);
  const replacements = [...variants].filter(([from, to]) => from !== to);
  return {
    sql: (value) => `EXISTS (
      WITH RECURSIVE
        source(content) AS (SELECT ${value}),
        folded(step, content) AS (
          SELECT 0, lower(content) FROM source WHERE content ${start.operator} ?
          UNION ALL
          SELECT step + 1, replace(content, json_extract(r.value, '$[0]'), json_extract(r.value, '$[1]'))
          FROM folded JOIN json_each(?) r ON r.key = step
        ),
        found(step, remaining) AS (
          SELECT 0, content FROM folded WHERE step = ${replacements.length}
          UNION ALL
          SELECT step + 1, substr(remaining, instr(remaining, w.value) + length(w.value))
          FROM found JOIN json_each(?) w ON w.key = step WHERE instr(remaining, w.value) > 0
        )
      SELECT 1 FROM found WHERE step = ${words.length}
    )`,
    params: [start.pattern, JSON.stringify(replacements), JSON.stringify(words)],
  };
}
