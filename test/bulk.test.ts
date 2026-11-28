import { describe, expect, it, vi } from 'vitest';
import {
  assertDryRunSupported,
  cardsByDeck,
  chunked,
  runBulk,
  type BulkOptions,
} from '../src/utils/bulk.js';
import { InputError } from '../src/utils/errors.js';
import { deckIdSearch, subtreeDeckIds } from '../src/utils/search.js';

const range = (n: number, start = 1) => Array.from({ length: n }, (_, i) => start + i);

function opts(overrides: Partial<BulkOptions> = {}) {
  const apply = vi.fn(async (_ids: number[]): Promise<unknown> => null);
  const find = vi.fn(async (_query: string) => range(5500));
  const options: BulkOptions = {
    op: 'suspend',
    kind: 'card',
    idsParam: 'cardIds',
    find,
    apply,
    done: 'Suspended',
    ...overrides,
  };
  return { apply, find, options };
}

describe('chunked', () => {
  it('splits into fixed-size chunks with a short tail', () => {
    expect(chunked(range(5), 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunked([], 2)).toEqual([]);
  });
});

describe('runBulk', () => {
  it('resolves a query server-side and applies it in chunks', async () => {
    const { options, apply, find } = opts({ query: 'deck:"Hrvatski"' });
    const text = await runBulk(options);
    expect(find).toHaveBeenCalledWith('deck:"Hrvatski"');
    expect(apply).toHaveBeenCalledTimes(6);
    expect(apply.mock.calls.flatMap((c) => c[0])).toEqual(range(5500));
    expect(text).toBe('✓ Suspended 5500 cards matching "deck:\\"Hrvatski\\""');
  });

  it('accepts explicit IDs (deduplicated) without searching', async () => {
    const { options, apply, find } = opts({ ids: [3, 3, 4] });
    expect(await runBulk(options)).toBe('✓ Suspended 2 cards');
    expect(find).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledWith([3, 4]);
  });

  it('requires exactly one of ids or query', async () => {
    await expect(runBulk(opts().options)).rejects.toThrow(/requires cardIds or query/);
    await expect(runBulk(opts({ ids: [1], query: 'x' }).options)).rejects.toThrow(/not both/);
  });

  it('dry run reports the count and sample IDs and writes nothing', async () => {
    const describe = vi.fn(async () => 'from: "A" 5500');
    const { options, apply } = opts({ query: 'is:due', dryRun: true, describe });
    const text = await runBulk(options);
    expect(apply).not.toHaveBeenCalled();
    expect(text).toContain('Dry run: suspend would affect 5500 cards matching "is:due"');
    expect(text).toContain('card IDs: 1, 2, 3, 4, 5, ...');
    expect(text).toContain('Nothing changed');
    expect(text).toContain('from: "A" 5500');
  });

  it('reports an empty match without writing', async () => {
    const { options, apply } = opts({ query: 'tag:nothing', find: vi.fn(async () => []) });
    expect(await runBulk(options)).toBe('No cards match "tag:nothing"; nothing changed.');
    expect(apply).not.toHaveBeenCalled();
  });

  it('says how far it got when a later chunk fails', async () => {
    const apply = vi.fn(async (ids: number[]) => {
      if (ids[0] === 2001) throw new Error('boom');
    });
    const { options } = opts({ query: 'x', apply });
    await expect(runBulk(options)).rejects.toThrow(/stopped after 2000 of 5500 cards.*boom/);
  });

  it('rethrows a failure on the first chunk unchanged', async () => {
    const apply = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(runBulk(opts({ ids: [1], apply }).options)).rejects.toThrow(/^boom$/);
  });
});

describe('cardsByDeck', () => {
  it('sums getDecks results across chunks, largest first', async () => {
    const getDecks = vi.fn(async ({ cards }: { cards: number[] }) => ({
      Small: cards.filter((c) => c % 100 === 0),
      Big: cards.filter((c) => c % 100 !== 0),
    }));
    const text = await cardsByDeck({ deck: { getDecks } }, range(1500));
    expect(getDecks).toHaveBeenCalledTimes(2);
    expect(text).toBe('from: "Big" 1485, "Small" 15');
  });
});

describe('search terms', () => {
  it('searches decks by ID, so special names like "filtered" and "current" are safe', () => {
    expect(deckIdSearch([5])).toBe('did:5');
    expect(deckIdSearch([5, 7])).toBe('did:5,7');
    expect(deckIdSearch([])).toBe('did:0');
  });

  it('collects a deck and its subdecks, case-insensitively, without prefix look-alikes', () => {
    const ids = { filtered: 1, 'filtered::Sub': 2, 'Filtered::Other': 3, filteredX: 4, current: 5 };
    expect(subtreeDeckIds(ids, 'filtered')).toEqual([1, 2, 3]);
    expect(subtreeDeckIds(ids, 'current')).toEqual([5]);
  });
});

describe('assertDryRunSupported', () => {
  it('rejects dryRun on operations that would ignore it, and allows supported ones', () => {
    expect(() => assertDryRunSupported('manage_decks', 'delete', true, ['move_cards'])).toThrow(
      InputError
    );
    expect(() => assertDryRunSupported('manage_decks', 'delete', true, ['move_cards'])).toThrow(
      /manage_decks delete doesn't support dryRun \(supported by: move_cards\); nothing was done/
    );
    expect(() =>
      assertDryRunSupported('manage_decks', 'move_cards', true, ['move_cards'])
    ).not.toThrow();
    expect(() =>
      assertDryRunSupported('manage_decks', 'delete', false, ['move_cards'])
    ).not.toThrow();
    expect(() =>
      assertDryRunSupported('manage_flashcards', 'create_batch', true, [
        'create_batch',
        'add_tags',
        'remove_tags',
      ])
    ).not.toThrow();
  });
});
