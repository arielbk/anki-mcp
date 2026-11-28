import { InputError } from './errors.js';
import { deckIdSearch, subtreeDeckIds } from './search.js';

interface DeckStats {
  deck_id: number;
  name: string;
  new_count: number;
  learn_count: number;
  review_count: number;
  total_in_deck: number;
}

/** The subset of YankiConnect used by get_stats, so tests can stub it. */
export interface DeckStatsClient {
  deck: {
    getDeckStats: (params: { decks: string[] }) => Promise<Record<string, DeckStats>>;
    deckNamesAndIds: () => Promise<Record<string, number>>;
  };
  card: { findCards: (params: { query: string }) => Promise<number[]> };
}

/** Merges get_stats' deckName/deckNames into one list. */
export function resolveDeckNames(deckName?: string, deckNames?: string[]): string[] {
  const names = [...(deckName ? [deckName] : []), ...(deckNames ?? [])];
  const unique = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (unique.length === 0) {
    throw new InputError(
      'get_stats requires deckName (one deck, e.g. "Spanish") or deckNames (array, e.g. ["Spanish", "French"])'
    );
  }
  return unique;
}

/**
 * One line per deck. AnkiConnect's getDeckStats CREATES any deck name it
 * doesn't know (it resolves names with create=true), so unknown names are
 * filtered out first and reported instead. Results are keyed by deck ID and
 * carry only the leaf name (Spanish::Verbs and French::Verbs are both
 * "Verbs"), so they are matched by ID.
 *
 * getDeckStats walks Anki's deck due tree, which hides the built-in Default
 * deck while it is empty (and Anki can leave out other decks too). A deck
 * that exists but is missing from the result is counted with findCards
 * instead of being reported as "Not found" (by deck ID: a deck named
 * "filtered" or "current" can't be searched with `deck:`).
 */
export async function getDeckStatsText(
  client: DeckStatsClient,
  deckName?: string,
  deckNames?: string[]
): Promise<string> {
  const names = resolveDeckNames(deckName, deckNames);
  const idsByName = await client.deck.deckNamesAndIds();
  const known = names.filter((n) => idsByName[n] !== undefined);
  const missing = names.filter((n) => idsByName[n] === undefined);
  const stats = known.length > 0 ? await client.deck.getDeckStats({ decks: known }) : {};
  const lines = ['deck: cards total | due today: new, learning, review'];
  for (const name of known) {
    const id = idsByName[name];
    const s = stats[String(id)] ?? Object.values(stats).find((x) => x.deck_id === id);
    if (!s) {
      const query = deckIdSearch(subtreeDeckIds(idsByName, name));
      const total = (await client.card.findCards({ query })).length;
      lines.push(
        total === 0
          ? `${name}: 0 total | new 0, learning 0, review 0 (empty${name === 'Default' ? '; Anki hides an empty Default deck' : ''})`
          : `${name}: ${total} total | due counts unavailable (Anki left this deck out of its deck tree)`
      );
      continue;
    }
    lines.push(
      `${name}: ${s.total_in_deck} total | new ${s.new_count}, learning ${s.learn_count}, review ${s.review_count}`
    );
  }
  if (missing.length > 0) {
    lines.push(
      `Not found: ${missing.map((m) => JSON.stringify(m)).join(', ')} (check names with manage_decks list)`
    );
  }
  return lines.join('\n');
}
