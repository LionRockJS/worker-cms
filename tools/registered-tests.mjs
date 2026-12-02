// Shared by the registers that name regression tests (check-requirements,
// check-trust-boundaries, check-secure-patterns).

/** The literal titles passed to it(), test() and their .each() forms. */
export function testTitles(source) {
  const pattern = /\b(?:it|test)(?:\.(?:each\([\s\S]*?\)|skip|only|concurrent))?\(\s*(['"`])((?:\\.|(?!\1).)+)\1/g;
  return new Set([...source.matchAll(pattern)].map((match) => match[2].replace(/\\(.)/g, '$1')));
}
