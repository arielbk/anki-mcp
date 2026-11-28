import { InputError, errorMessage } from './errors.js';

/**
 * Shared plumbing for bulk operations that take either explicit IDs or an
 * Anki search query (suspend, move_cards, add_tags, ...): resolve the query
 * server-side, support a dry run, and send IDs to AnkiConnect in chunks so
 * thousands of cards neither travel through the conversation nor block Anki
 * in one huge request.
 */

/** IDs per AnkiConnect request. */
export const BULK_CHUNK_SIZE = 1000;
/** IDs shown in a dry run. */
export const SAMPLE_SIZE = 5;

export type BulkKind = 'card' | 'note';

export function chunked<T>(items: readonly T[], size = BULK_CHUNK_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

export function countOf(n: number, kind: BulkKind): string {
  return `${n} ${kind}${n === 1 ? '' : 's'}`;
}

export interface BulkOptions {
  /** Operation name for messages, e.g. "suspend". */
  op: string;
  kind: BulkKind;
  /** Name of the ID parameter for messages ("cardIds" / "noteIds"). */
  idsParam: string;
  ids?: number[] | undefined;
  query?: string | undefined;
  dryRun?: boolean | undefined;
  /** findCards / findNotes. */
  find: (query: string) => Promise<number[]>;
  /** Applies the operation to one chunk of IDs. */
  apply: (ids: number[]) => Promise<unknown>;
  /** Past-tense verb phrase placed before the count, e.g. "Suspended", "Moved". */
  done: string;
  /** Text after the count, e.g. ` to "Spanish"`. */
  suffix?: string;
  /** Extra detail computed before writing (shown in dry runs too). */
  describe?: (ids: number[]) => Promise<string | undefined>;
  chunkSize?: number;
}

/** Thrown when a chunk fails after earlier chunks were applied. */
export class PartialBulkError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PartialBulkError';
  }
}

/** Resolves exactly one of ids / query to a list of IDs. */
export async function resolveBulkIds(
  opts: Pick<BulkOptions, 'op' | 'kind' | 'idsParam' | 'ids' | 'query' | 'find'>
): Promise<number[]> {
  const hasIds = opts.ids !== undefined && opts.ids.length > 0;
  const query = opts.query?.trim() ?? '';
  const hasQuery = query !== '';
  if (hasIds && hasQuery) {
    throw new InputError(`${opts.op} takes either ${opts.idsParam} or query, not both`);
  }
  if (!hasIds && !hasQuery) {
    throw new InputError(
      `${opts.op} requires ${opts.idsParam} or query (Anki search syntax, e.g. 'deck:"Spanish" is:new')`
    );
  }
  if (hasIds) return [...new Set(opts.ids)];
  return opts.find(query);
}

/** Runs a bulk operation and returns the result text. */
export async function runBulk(opts: BulkOptions): Promise<string> {
  const ids = await resolveBulkIds(opts);
  const query = opts.query?.trim();
  const matching = query ? ` matching ${JSON.stringify(query)}` : '';
  if (ids.length === 0) {
    return `No ${opts.kind}s match ${JSON.stringify(query)}; nothing changed.`;
  }

  const detail = opts.describe ? await opts.describe(ids) : undefined;
  const detailLine = detail ? `\n${detail}` : '';

  if (opts.dryRun) {
    const sample = ids.slice(0, SAMPLE_SIZE).join(', ');
    const more = ids.length > SAMPLE_SIZE ? ', ...' : '';
    return `Dry run: ${opts.op} would affect ${countOf(ids.length, opts.kind)}${matching} (${opts.kind} IDs: ${sample}${more}). Nothing changed; run again without dryRun to apply.${detailLine}`;
  }

  let applied = 0;
  for (const chunk of chunked(ids, opts.chunkSize)) {
    try {
      await opts.apply(chunk);
    } catch (error) {
      if (applied === 0) throw error;
      throw new PartialBulkError(
        `${opts.op} stopped after ${applied} of ${ids.length} ${opts.kind}s (sent in chunks of ${opts.chunkSize ?? BULK_CHUNK_SIZE}): ${errorMessage(error)}. The first ${applied} were applied; check before retrying.`,
        { cause: error }
      );
    }
    applied += chunk.length;
  }
  return `✓ ${opts.done} ${countOf(ids.length, opts.kind)}${matching}${opts.suffix ?? ''}${detailLine}`;
}

/** The subset of YankiConnect used to group cards by deck. */
export interface CardDecksClient {
  deck: { getDecks: (params: { cards: number[] }) => Promise<Record<string, number[]>> };
}

/** Card counts per current deck, largest first, e.g. "from: Spanish 40, French 2". */
export async function cardsByDeck(client: CardDecksClient, cardIds: number[]): Promise<string> {
  const counts = new Map<string, number>();
  for (const chunk of chunked(cardIds)) {
    const decks = await client.deck.getDecks({ cards: chunk });
    for (const [deck, ids] of Object.entries(decks)) {
      counts.set(deck, (counts.get(deck) ?? 0) + ids.length);
    }
  }
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([deck, n]) => `${JSON.stringify(deck)} ${n}`);
  return `from: ${parts.join(', ')}`;
}

/**
 * Rejects dryRun on an operation that doesn't support it, so a "dry run"
 * never silently writes for real.
 */
export function assertDryRunSupported(
  tool: string,
  operation: string,
  dryRun: boolean | undefined,
  supported: readonly string[]
): void {
  if (dryRun && !supported.includes(operation)) {
    throw new InputError(
      `${tool} ${operation} doesn't support dryRun (supported by: ${supported.join(', ')}); nothing was done. Call it again without dryRun.`
    );
  }
}
