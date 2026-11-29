import { chunked, PartialBulkError, resolveBulkIds } from './bulk.js';
import { queueLabel } from './cardState.js';
import { errorMessage, InputError } from './errors.js';
import { deckIdSearch } from './search.js';

/*
 * Reposition new cards: set the queue position Anki uses to pick new cards.
 *
 * For a new card (type 0) Anki stores its position in `due`; suspended and
 * buried new cards keep it too. Review/learning cards use `due` for a day
 * number or timestamp, so they are never written. Cards in a filtered deck
 * are skipped as well: there `due` is the filtered deck's order and the real
 * position sits in `odue`, which AnkiConnect's cardsInfo doesn't return.
 *
 * Writes go through setSpecificValueOfCard, which updates mod/usn so the
 * change syncs. It needs integer values: strings fail with "'str' object
 * cannot be interpreted as an integer" (checked against AnkiConnect 6).
 */

/** Actions per AnkiConnect `multi` request. */
export const WRITE_CHUNK_SIZE = 200;
/** Planned moves listed in the reply. */
export const LIST_LIMIT = 100;

export interface RepositionCardInfo {
  cardId: number;
  queue: number;
  type: number;
  due: number;
  deckName: string;
}

/** The subset of YankiConnect used here, so tests can stub it. */
export interface RepositionClient {
  card: {
    findCards: (params: { query: string }) => Promise<number[]>;
    cardsInfo: (params: { cards: number[] }) => Promise<RepositionCardInfo[]>;
  };
  deck: {
    deckNamesAndIds: () => Promise<Record<string, number>>;
    getDeckConfig: (params: { deck: string }) => Promise<unknown>;
  };
  miscellaneous: {
    multi: (params: { actions: Array<{ action: string; params: unknown }> }) => Promise<unknown[]>;
  };
}

export interface RepositionOptions {
  cardIds?: number[] | undefined;
  query?: string | undefined;
  start?: number | undefined;
  step?: number | undefined;
  shift?: boolean | undefined;
  dryRun?: boolean | undefined;
}

interface Move {
  cardId: number;
  from: number;
  to: number;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function cardsInfo(client: RepositionClient, ids: number[]): Promise<RepositionCardInfo[]> {
  const out: RepositionCardInfo[] = [];
  for (const chunk of chunked(ids)) out.push(...(await client.card.cardsInfo({ cards: chunk })));
  return out;
}

/** IDs among `ids` that sit in a filtered deck. */
async function inFilteredDecks(client: RepositionClient, ids: number[]): Promise<Set<number>> {
  const found = new Set<number>();
  for (const chunk of chunked(ids)) {
    for (const id of await client.card.findCards({
      query: `cid:${chunk.join(',')} deck:filtered`,
    })) {
      found.add(id);
    }
  }
  return found;
}

/** Lowest position among the new cards (outside filtered decks) of these decks. */
async function lowestPosition(client: RepositionClient, deckNames: string[]): Promise<number> {
  const idsByName = await client.deck.deckNamesAndIds();
  const deckIds = deckNames.map((n) => idsByName[n]).filter((id): id is number => id !== undefined);
  const ids = await client.card.findCards({
    query: `${deckIdSearch(deckIds)} is:new -deck:filtered`,
  });
  let low = Infinity;
  for (const c of await cardsInfo(client, ids)) if (c.type === 0 && c.due < low) low = c.due;
  return Number.isFinite(low) ? low : 0;
}

/** Decks whose options don't gather new cards by position, with their gather order. */
async function gatherWarnings(client: RepositionClient, deckNames: string[]): Promise<string[]> {
  const byPosition = new Set([0, 1]); // deck, ascending_position
  const names: Record<number, string> = {
    2: 'descending_position',
    3: 'random_notes',
    4: 'random_cards',
    5: 'deck_then_random_notes',
  };
  const out: string[] = [];
  for (const deck of deckNames) {
    try {
      const config = (await client.deck.getDeckConfig({ deck })) as {
        newGatherPriority?: unknown;
        dyn?: unknown;
      } | null;
      const value = config?.newGatherPriority;
      if (typeof value === 'number' && !byPosition.has(value)) {
        out.push(`${JSON.stringify(deck)} (${names[value] ?? `gather order ${value}`})`);
      }
    } catch {
      // Best effort: the positions are written either way.
    }
  }
  return out;
}

async function writeDue(client: RepositionClient, moves: Move[], what: string): Promise<void> {
  let applied = 0;
  for (const chunk of chunked(moves, WRITE_CHUNK_SIZE)) {
    let results: unknown[];
    try {
      results = await client.miscellaneous.multi({
        actions: chunk.map((m) => ({
          action: 'setSpecificValueOfCard',
          params: { card: m.cardId, keys: ['due'], newValues: [m.to], warning_check: true },
        })),
      });
    } catch (error) {
      if (applied === 0) throw error;
      throw new PartialBulkError(
        `reposition stopped after ${applied} of ${moves.length} ${what}: ${errorMessage(error)}. The first ${applied} were written; check positions with manage_flashcards find include ["state"] before retrying.`,
        { cause: error }
      );
    }
    const failed = chunk.map((m, i) => ({ m, r: results[i] })).filter(({ r }) => !writeOk(r));
    if (failed.length > 0) {
      const sample = failed
        .slice(0, 3)
        .map(({ m, r }) => `${m.cardId}: ${writeError(r)}`)
        .join('; ');
      throw new PartialBulkError(
        `reposition could not write ${plural(failed.length, 'card')} (${sample}). ${applied + chunk.length - failed.length} of ${moves.length} ${what} were written.`
      );
    }
    applied += chunk.length;
  }
}

/** multi wraps each result as { result, error }; setSpecificValueOfCard returns [true] or [[false, reason]]. */
function unwrap(item: unknown): unknown {
  return item !== null && typeof item === 'object' && 'result' in item
    ? (item as { result: unknown }).result
    : item;
}
function writeOk(item: unknown): boolean {
  const r = unwrap(item);
  return Array.isArray(r) && r[0] === true;
}
function writeError(item: unknown): string {
  if (
    item !== null &&
    typeof item === 'object' &&
    'error' in item &&
    (item as { error: unknown }).error
  ) {
    return String((item as { error: unknown }).error);
  }
  const r = unwrap(item);
  if (Array.isArray(r) && Array.isArray(r[0])) return String(r[0][1] ?? 'failed');
  return 'failed';
}

function checkInt(name: string, value: number | undefined, min: number): void {
  if (value !== undefined && (!Number.isInteger(value) || value < min)) {
    throw new InputError(`reposition ${name} must be an integer >= ${min}`);
  }
}

/** Repositions new cards and returns the reply text. */
export async function repositionNewCards(
  client: RepositionClient,
  opts: RepositionOptions
): Promise<string> {
  checkInt('start', opts.start, 0);
  checkInt('step', opts.step, 1);
  const step = opts.step ?? 1;
  const ids = await resolveBulkIds({
    op: 'reposition',
    kind: 'card',
    idsParam: 'cardIds',
    ids: opts.cardIds,
    query: opts.query,
    find: (q) => client.card.findCards({ query: q }),
  });
  if (ids.length === 0) {
    return `No cards match ${JSON.stringify(opts.query?.trim())}; nothing changed.`;
  }

  const info = new Map((await cardsInfo(client, ids)).map((c) => [c.cardId, c]));
  const filtered = await inFilteredDecks(client, ids);
  const skipped: string[] = [];
  let eligible: RepositionCardInfo[] = [];
  for (const id of ids) {
    const c = info.get(id);
    if (!c) skipped.push(`${id} (not found)`);
    else if (filtered.has(id)) skipped.push(`${id} (in a filtered deck)`);
    else if (c.type !== 0) skipped.push(`${id} (${queueLabel(c)}, not new)`);
    else eligible.push(c);
  }
  // A query has no order of its own: keep the cards' current relative order.
  if (opts.query?.trim()) eligible = eligible.sort((a, b) => a.due - b.due || a.cardId - b.cardId);

  const skippedLine =
    skipped.length > 0
      ? `\nSkipped ${plural(skipped.length, 'card')} (only new cards have a queue position; their scheduling is unchanged): ${skipped.slice(0, 20).join(', ')}${skipped.length > 20 ? ', ...' : ''}`
      : '';
  if (eligible.length === 0) return `No new cards to reposition; nothing changed.${skippedLine}`;

  const decks = [...new Set(eligible.map((c) => c.deckName))];
  const start = opts.start ?? (await lowestPosition(client, decks));
  const moves: Move[] = eligible.map((c, i) => ({
    cardId: c.cardId,
    from: c.due,
    to: start + i * step,
  }));
  const end = start + (moves.length - 1) * step;

  // Like Anki's "Shift position of existing cards": push other new cards at or
  // after `start` down just far enough to clear the range.
  let shifts: Move[] = [];
  let shiftBy = 0;
  if (opts.shift) {
    const selected = new Set(eligible.map((c) => c.cardId));
    const otherIds = (
      await client.card.findCards({ query: `is:new prop:pos>=${start} -deck:filtered` })
    ).filter((id) => !selected.has(id));
    const others = (await cardsInfo(client, otherIds)).filter(
      (c) => c.type === 0 && c.due >= start
    );
    if (others.length > 0) {
      const low = Math.min(...others.map((c) => c.due));
      shiftBy = end - low + 1;
      if (shiftBy > 0) {
        shifts = others.map((c) => ({ cardId: c.cardId, from: c.due, to: c.due + shiftBy }));
      }
    }
  }

  const changed = moves.filter((m) => m.from !== m.to);
  const warnings = await gatherWarnings(client, decks);
  const range =
    start === end
      ? `position ${start}`
      : `positions ${start}–${end}${step > 1 ? ` (step ${step})` : ''}`;
  const list = moves
    .slice(0, LIST_LIMIT)
    .map((m) => `  ${m.cardId}: #${m.from} → #${m.to}`)
    .join('\n');
  const more = moves.length > LIST_LIMIT ? `\n  ... ${moves.length - LIST_LIMIT} more` : '';
  const shiftLine =
    shifts.length > 0
      ? `\n${opts.dryRun ? 'Would shift' : 'Shifted'} ${plural(shifts.length, 'other new card')} down by ${shiftBy} to make room.`
      : '';
  const warnLine =
    warnings.length > 0
      ? `\nNote: positions only set the order when a deck gathers new cards by deck or ascending position. Not the case for ${warnings.join(', ')}; change it with manage_decks set_display_order (newGatherOrder "deck" or "ascending_position").`
      : '';
  const unchanged = moves.length - changed.length;
  const unchangedNote = unchanged > 0 ? ` (${unchanged} already there)` : '';

  if (opts.dryRun) {
    return `Dry run: reposition would put ${plural(moves.length, 'new card')} at ${range}${unchangedNote}. Nothing changed; run again without dryRun to apply.${shiftLine}${skippedLine}${warnLine}\n${list}${more}`;
  }

  await writeDue(client, shifts, 'shifted cards');
  await writeDue(client, changed, 'repositioned cards');
  return `✓ Repositioned ${plural(moves.length, 'new card')} to ${range}${unchangedNote}.${shiftLine}${skippedLine}${warnLine}\n${list}${more}`;
}
