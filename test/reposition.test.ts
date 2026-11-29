import { describe, expect, it, vi } from 'vitest';
import {
  repositionNewCards,
  type RepositionCardInfo,
  type RepositionClient,
} from '../src/utils/reposition.js';

/**
 * In-memory collection. Understands the searches reposition generates:
 * `cid:1,2 deck:filtered`, `did:1,2 is:new -deck:filtered`,
 * `is:new prop:pos>=N -deck:filtered`, and a plain `deck:X` for query input.
 * setSpecificValueOfCard (via multi) only accepts integers, like AnkiConnect.
 */
function fakeAnki(
  cards: Array<Partial<RepositionCardInfo> & { cardId: number; filtered?: boolean }>,
  opts: { gather?: Record<string, number> } = {}
) {
  const store = new Map(
    cards.map((c) => [
      c.cardId,
      { queue: 0, type: 0, due: 0, deckName: 'Eng', filtered: false, ...c },
    ])
  );
  const deckIds: Record<string, number> = { Eng: 1, Other: 2 };
  const isNew = (c: { type: number }) => c.type === 0;
  const findCards = vi.fn(async ({ query }: { query: string }) => {
    const all = [...store.values()];
    let m = /^cid:([\d,]+) deck:filtered$/.exec(query);
    if (m) {
      const ids = new Set(m[1]!.split(',').map(Number));
      return all.filter((c) => ids.has(c.cardId) && c.filtered).map((c) => c.cardId);
    }
    m = /^did:([\d,]+) is:new -deck:filtered$/.exec(query);
    if (m) {
      const ids = new Set(m[1]!.split(',').map(Number));
      return all
        .filter((c) => ids.has(deckIds[c.deckName]!) && isNew(c) && !c.filtered)
        .map((c) => c.cardId);
    }
    m = /^is:new prop:pos>=(\d+) -deck:filtered$/.exec(query);
    if (m) {
      const min = Number(m[1]);
      return all.filter((c) => isNew(c) && !c.filtered && c.due >= min).map((c) => c.cardId);
    }
    m = /^deck:(\w+)$/.exec(query);
    if (m) return all.filter((c) => c.deckName === m![1]).map((c) => c.cardId);
    throw new Error(`fake can't parse ${query}`);
  });
  const multi = vi.fn(
    async ({ actions }: { actions: Array<{ action: string; params: unknown }> }) =>
      actions.map(({ action, params }) => {
        const p = params as { card: number; keys: string[]; newValues: unknown[] };
        if (action !== 'setSpecificValueOfCard' || p.keys[0] !== 'due') {
          return { result: null, error: 'unexpected action' };
        }
        const value = p.newValues[0];
        if (typeof value !== 'number') {
          return {
            result: [[false, "'str' object cannot be interpreted as an integer"]],
            error: null,
          };
        }
        store.get(p.card)!.due = value;
        return { result: [true], error: null };
      })
  );
  const client: RepositionClient = {
    card: {
      findCards,
      cardsInfo: vi.fn(async ({ cards: ids }) =>
        ids.map((id) => {
          const c = store.get(id);
          if (!c) return {} as RepositionCardInfo;
          const { filtered: _f, ...info } = c;
          return info;
        })
      ),
    },
    deck: {
      deckNamesAndIds: vi.fn(async () => deckIds),
      getDeckConfig: vi.fn(async ({ deck }) => ({ newGatherPriority: opts.gather?.[deck] ?? 0 })),
    },
    miscellaneous: { multi },
  };
  const due = (id: number) => store.get(id)!.due;
  return { client, multi, due };
}

describe('repositionNewCards', () => {
  it('orders cardIds from the front of the deck queue by default', async () => {
    const { client, due } = fakeAnki([
      { cardId: 1, due: 10 },
      { cardId: 2, due: 11 },
      { cardId: 3, due: 12 },
    ]);
    const text = await repositionNewCards(client, { cardIds: [3, 1, 2] });
    expect([due(3), due(1), due(2)]).toEqual([10, 11, 12]);
    expect(text).toContain('✓ Repositioned 3 new cards to positions 10–12');
    expect(text).toContain('3: #12 → #10');
  });

  it('honours start and step', async () => {
    const { client, due } = fakeAnki([
      { cardId: 1, due: 10 },
      { cardId: 2, due: 11 },
    ]);
    await repositionNewCards(client, { cardIds: [2, 1], start: 100, step: 5 });
    expect([due(2), due(1)]).toEqual([100, 105]);
  });

  it('skips and reports cards that are not new, leaving their due untouched', async () => {
    const { client, due } = fakeAnki([
      { cardId: 1, due: 10 },
      { cardId: 2, queue: 2, type: 2, due: 4321 },
      { cardId: 3, queue: 1, type: 1, due: 1700000000 },
      { cardId: 4, due: 5, filtered: true },
    ]);
    const text = await repositionNewCards(client, { cardIds: [2, 3, 4, 1, 99], start: 0 });
    expect(due(2)).toBe(4321);
    expect(due(3)).toBe(1700000000);
    expect(due(4)).toBe(5);
    expect(due(1)).toBe(0);
    expect(text).toMatch(/Skipped 4 cards/);
    expect(text).toContain('2 (review, not new)');
    expect(text).toContain('3 (learning, not new)');
    expect(text).toContain('4 (in a filtered deck)');
    expect(text).toContain('99 (not found)');
  });

  it('repositions suspended new cards (they keep a queue position)', async () => {
    const { client, due } = fakeAnki([{ cardId: 1, queue: -1, type: 0, due: 50 }]);
    await repositionNewCards(client, { cardIds: [1], start: 7 });
    expect(due(1)).toBe(7);
  });

  it('dryRun reports planned positions and writes nothing', async () => {
    const { client, multi, due } = fakeAnki([
      { cardId: 1, due: 10 },
      { cardId: 2, due: 11 },
    ]);
    const text = await repositionNewCards(client, { cardIds: [2, 1], dryRun: true });
    expect(multi).not.toHaveBeenCalled();
    expect([due(1), due(2)]).toEqual([10, 11]);
    expect(text).toMatch(/^Dry run: reposition would put 2 new cards at positions 10–11/);
    expect(text).toContain('2: #11 → #10');
  });

  it('with a query, keeps the current relative order', async () => {
    const { client, due } = fakeAnki([
      { cardId: 1, due: 30 },
      { cardId: 2, due: 20 },
      { cardId: 3, due: 5, deckName: 'Other' },
    ]);
    await repositionNewCards(client, { query: 'deck:Eng', start: 0 });
    expect([due(2), due(1), due(3)]).toEqual([0, 1, 5]);
  });

  it('shift pushes other new cards down just far enough', async () => {
    const { client, due } = fakeAnki([
      { cardId: 1, due: 0 },
      { cardId: 2, due: 1 },
      { cardId: 3, due: 2 },
      { cardId: 8, due: 8 },
      { cardId: 9, due: 9 },
    ]);
    const text = await repositionNewCards(client, { cardIds: [8, 9], start: 0, shift: true });
    expect([due(8), due(9)]).toEqual([0, 1]);
    expect([due(1), due(2), due(3)]).toEqual([2, 3, 4]);
    expect(text).toContain('Shifted 3 other new cards down by 2');
  });

  it('warns when the deck does not gather new cards by position', async () => {
    const { client } = fakeAnki([{ cardId: 1, due: 1 }], { gather: { Eng: 3 } });
    const text = await repositionNewCards(client, { cardIds: [1], start: 0 });
    expect(text).toContain('"Eng" (random_notes)');
    expect(text).toContain('set_display_order');
  });

  it('skips writes for cards already in place', async () => {
    const { client, multi } = fakeAnki([
      { cardId: 1, due: 0 },
      { cardId: 2, due: 1 },
    ]);
    const text = await repositionNewCards(client, { cardIds: [1, 2], start: 0 });
    expect(multi).not.toHaveBeenCalled();
    expect(text).toContain('(2 already there)');
  });

  it('rejects both cardIds and query, and neither', async () => {
    const { client } = fakeAnki([]);
    await expect(repositionNewCards(client, { cardIds: [1], query: 'deck:Eng' })).rejects.toThrow(
      /either cardIds or query/
    );
    await expect(repositionNewCards(client, {})).rejects.toThrow(/requires cardIds or query/);
  });

  it('surfaces per-card write failures', async () => {
    const { client, multi } = fakeAnki([{ cardId: 1, due: 5 }]);
    multi.mockResolvedValueOnce([{ result: [[false, 'boom']], error: null }]);
    await expect(repositionNewCards(client, { cardIds: [1], start: 0 })).rejects.toThrow(
      /could not write 1 card \(1: boom\)/
    );
  });
});
