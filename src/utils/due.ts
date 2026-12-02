import { ankiClient } from './ankiClient.js';

/**
 * Due checks via Anki's own `is:due` search rather than AnkiConnect `areDue`. For a new card,
 * `due` holds its queue position, which `areDue` compares against today's day number, so it
 * reports every new card as due. `is:due` matches only review and learning cards due now,
 * the same cards Anki's due counts show.
 */

const CHUNK = 500;

/** The subset of `cardIds` that are due now. */
export async function dueCardIds(cardIds: number[]): Promise<Set<number>> {
  const due = new Set<number>();
  for (let i = 0; i < cardIds.length; i += CHUNK) {
    const chunk = cardIds.slice(i, i + CHUNK);
    const found = await ankiClient.card.findCards({ query: `cid:${chunk.join(',')} is:due` });
    for (const id of found) due.add(id);
  }
  return due;
}

/** Cards matching `query` that are due now. */
export function findDueCards(query: string): Promise<number[]> {
  return ankiClient.card.findCards({ query: `(${query}) is:due` });
}
