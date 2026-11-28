/**
 * Builders for Anki search terms. Inside a quoted search term, `\` and `"`
 * must be escaped, and `*` / `_` are wildcards unless escaped, so a deck
 * named "a_b*" only matches itself.
 */

export function escapeSearchValue(value: string): string {
  return value.replace(/[\\"*_]/g, (c) => `\\${c}`);
}

/** Matches cards in the deck AND its subdecks (Anki's `deck:` semantics). */
export function deckSearch(deckName: string): string {
  return `"deck:${escapeSearchValue(deckName)}"`;
}

/** Matches cards in the deck itself, excluding its subdecks. */
export function exactDeckSearch(deckName: string): string {
  return `${deckSearch(deckName)} -"deck:${escapeSearchValue(deckName)}::*"`;
}
