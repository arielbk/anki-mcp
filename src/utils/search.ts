/**
 * Builders for Anki search terms.
 *
 * Deck searches use deck IDs (`did:`), not names: `deck:"..."` can't be
 * escaped for every name. `deck:filtered` means "cards in any filtered deck"
 * and `deck:current` the deck selected in Anki, quoted or not, so a deck
 * literally named "filtered" or "current" can't be searched by name.
 */

/** Matches cards in exactly these decks (no subdecks). Never matches anything for []. */
export function deckIdSearch(deckIds: number[]): string {
  if (deckIds.length === 0) return 'did:0';
  return `did:${deckIds.join(',')}`;
}

const lower = (s: string) => s.toLowerCase();

/** The IDs of `deckName` and all its subdecks (Anki's `deck:` semantics). */
export function subtreeDeckIds(idsByName: Record<string, number>, deckName: string): number[] {
  const root = lower(deckName);
  return Object.entries(idsByName)
    .filter(([name]) => lower(name) === root || lower(name).startsWith(`${root}::`))
    .map(([, id]) => id);
}
