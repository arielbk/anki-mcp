import { describe, expect, it, vi } from 'vitest';
import {
  deleteDecksReport,
  planRename,
  renameDeck,
  type DeckOpsClient,
} from '../src/utils/deckOps.js';
import { getDeckStatsText, type DeckStatsClient } from '../src/utils/deckStats.js';

type Config = Awaited<ReturnType<DeckOpsClient['deck']['getDeckConfig']>>;

const unescape = (s: string) => s.replace(/\\(.)/g, '$1');

/**
 * In-memory collection that understands the two search shapes deckOps
 * generates: "deck:X" (deck + subdecks) and "deck:X" -"deck:X::*" (exact).
 * Never talks to a real Anki.
 */
function fakeAnki(init: {
  decks: Record<string, number>; // deck -> config ID
  cards: Record<number, string>; // card ID -> deck
  configs: Array<{ id: number; name: string; dyn?: boolean }>;
}) {
  const decks = new Map(Object.entries(init.decks));
  const cards = new Map(Object.entries(init.cards).map(([id, d]) => [Number(id), d]));
  const configs = new Map(init.configs.map((c) => [c.id, c as unknown as Config]));
  const inTree = (deck: string, root: string) =>
    deck.toLowerCase() === root.toLowerCase() ||
    deck.toLowerCase().startsWith(`${root.toLowerCase()}::`);
  const findCards = vi.fn(async ({ query }: { query: string }) => {
    const m = /^"deck:((?:\\.|[^"\\])*)"( -"deck:(?:\\.|[^"\\])*::\*")?$/.exec(query);
    if (!m) throw new Error(`fake can't parse ${query}`);
    const root = unescape(m[1]!);
    const exact = Boolean(m[2]);
    return [...cards.entries()]
      .filter(([, d]) => (exact ? d.toLowerCase() === root.toLowerCase() : inTree(d, root)))
      .map(([id]) => id);
  });
  const client = {
    card: { findCards },
    deck: {
      deckNames: vi.fn(async () => [...decks.keys()]),
      createDeck: vi.fn(async ({ deck }: { deck: string }) => {
        const parts = deck.split('::');
        for (let i = 1; i <= parts.length; i++) {
          const name = parts.slice(0, i).join('::');
          if (![...decks.keys()].some((d) => d.toLowerCase() === name.toLowerCase())) {
            decks.set(name, 1);
          }
        }
        return 1;
      }),
      changeDeck: vi.fn(async ({ cards: ids, deck }: { cards: number[]; deck: string }) => {
        ids.forEach((id) => cards.set(id, deck));
        return null;
      }),
      deleteDecks: vi.fn(async ({ decks: names }: { decks: string[] }) => {
        for (const name of names) {
          for (const d of [...decks.keys()]) {
            if (inTree(d, name) && d !== 'Default') decks.delete(d);
          }
          for (const [id, d] of [...cards.entries()]) if (inTree(d, name)) cards.delete(id);
        }
        return null;
      }),
      getDeckConfig: vi.fn(async ({ deck }: { deck: string }) => {
        const id = decks.get(deck);
        return (id === undefined ? false : configs.get(id)) as Config;
      }),
      setDeckConfigId: vi.fn(
        async ({ configId, decks: names }: { configId: number; decks: string[] }) => {
          names.forEach((d) => decks.set(d, configId));
          return true;
        }
      ),
      saveDeckConfig: vi.fn(async ({ config }: { config: Config }) => {
        configs.set(config.id, config);
        return true;
      }),
      cloneDeckConfigId: vi.fn(async () => false as const),
    },
    miscellaneous: {
      multi: vi.fn(async ({ actions }: { actions: Array<{ params: { deck: string } }> }) =>
        actions.map((a) => ({ result: configs.get(decks.get(a.params.deck) ?? -1), error: null }))
      ),
    },
  } satisfies DeckOpsClient;
  return { client, decks, cards, configs };
}

describe('planRename', () => {
  const all = [
    'Default',
    'Interview prep',
    'Interview prep::SQL',
    'Interview prep::SQL::Joins',
    'Interview',
  ];

  it('maps the deck and its subdecks, parents first, leaving prefix look-alikes alone', () => {
    const plan = planRename(all, 'Interview prep', 'Engineering');
    expect(plan.steps).toEqual([
      { from: 'Interview prep', to: 'Engineering' },
      { from: 'Interview prep::SQL', to: 'Engineering::SQL' },
      { from: 'Interview prep::SQL::Joins', to: 'Engineering::SQL::Joins' },
    ]);
    expect(plan.existingTargets).toEqual([]);
  });

  it('normalises spacing around :: and flags existing targets case-insensitively', () => {
    const plan = planRename(all, 'Interview prep::SQL', ' interview :: SQL ');
    expect(plan.newName).toBe('interview::SQL');
    expect(planRename(all, 'Interview prep', 'interview').existingTargets).toEqual(['Interview']);
  });

  it('rejects unknown decks, case-only renames, and renames into itself', () => {
    expect(() => planRename(all, 'interview prep', 'X')).toThrow(/did you mean "Interview prep"/);
    expect(() => planRename(all, 'Interview prep', 'INTERVIEW PREP')).toThrow(/case-insensitive/);
    expect(() => planRename(all, 'Interview prep', 'Interview prep::Sub')).toThrow(/inside/);
    expect(() => planRename(all, 'Interview prep::SQL', 'Interview prep')).toThrow(/inside/);
    expect(() => planRename(all, 'Interview prep', 'A::::B')).toThrow(/empty/);
  });
});

describe('renameDeck', () => {
  function collection() {
    return fakeAnki({
      decks: { Default: 1, 'Interview prep': 50, 'Interview prep::SQL_*': 1, Other: 1 },
      cards: { 1: 'Interview prep', 2: 'Interview prep', 3: 'Interview prep::SQL_*', 4: 'Other' },
      configs: [
        { id: 1, name: 'Default' },
        { id: 50, name: 'Interview prep' },
      ],
    });
  }

  it('moves cards deck by deck, keeps presets, deletes the empty old tree', async () => {
    const { client, decks, cards, configs } = collection();
    const text = await renameDeck(client, 'Interview prep', 'Engineering');

    expect([...decks.keys()].sort()).toEqual([
      'Default',
      'Engineering',
      'Engineering::SQL_*',
      'Other',
    ]);
    expect(decks.get('Engineering')).toBe(50);
    expect(decks.get('Engineering::SQL_*')).toBe(1);
    expect(cards.get(1)).toBe('Engineering');
    expect(cards.get(3)).toBe('Engineering::SQL_*');
    expect(cards.get(4)).toBe('Other');
    // The preset created for the old deck follows its name.
    expect(configs.get(50)?.name).toBe('Engineering');
    expect(text).toContain('moved 3 card(s) across 2 deck(s)');
    expect(text).toContain('"Interview prep::SQL_*" → "Engineering::SQL_*": 1 card(s)');
    expect(text).toContain('renamed to "Engineering"');
    expect(text).toContain('Old deck(s) deleted');
    expect(text).toMatch(/studied today/);
    // Subdeck names with wildcards were escaped.
    expect(client.card.findCards).toHaveBeenCalledWith({
      query: '"deck:Interview prep::SQL\\_\\*" -"deck:Interview prep::SQL\\_\\*::*"',
    });
  });

  it('refuses to merge into an existing deck that has cards, before writing', async () => {
    const { client } = collection();
    await expect(renameDeck(client, 'Interview prep', 'other')).rejects.toThrow(
      /"Other" already exists and has 1 card/
    );
    expect(client.deck.createDeck).not.toHaveBeenCalled();
    expect(client.deck.changeDeck).not.toHaveBeenCalled();
  });

  it('refuses filtered decks in the tree', async () => {
    const { client } = fakeAnki({
      decks: { A: 1, 'A::F': 9 },
      cards: {},
      configs: [
        { id: 1, name: 'Default' },
        { id: 9, name: 'F', dyn: true },
      ],
    });
    await expect(renameDeck(client, 'A', 'B')).rejects.toThrow(/filtered deck/);
    expect(client.deck.createDeck).not.toHaveBeenCalled();
  });
});

describe('deleteDecksReport', () => {
  function collection() {
    return fakeAnki({
      decks: { Default: 1, Full: 1, 'Full::Sub': 1, Empty: 1 },
      cards: { 1: 'Full', 2: 'Full::Sub' },
      configs: [{ id: 1, name: 'Default' }],
    });
  }

  it('reports cards per deck (counted before deleting) and unknown names', async () => {
    const { client, decks } = collection();
    const text = await deleteDecksReport(client, ['Full', 'Empty', 'Nope']);
    expect(text).toContain('✓ Deleted "Full" (2 cards, incl. 1 subdeck(s)), "Empty" (0 cards)');
    expect(text).toContain('Not found (nothing deleted for these): "Nope"');
    expect([...decks.keys()]).toEqual(['Default']);
  });

  it('requireEmpty refuses and deletes nothing if any deck has cards', async () => {
    const { client, decks } = collection();
    await expect(deleteDecksReport(client, ['Empty', 'Full'], true)).rejects.toThrow(
      /requireEmpty.*"Full" \(2 cards/
    );
    expect(client.deck.deleteDecks).not.toHaveBeenCalled();
    expect(decks.has('Empty')).toBe(true);
  });

  it('requireEmpty deletes empty decks', async () => {
    const { client, decks } = collection();
    expect(await deleteDecksReport(client, ['Empty'], true)).toBe('✓ Deleted "Empty" (0 cards)');
    expect(decks.has('Empty')).toBe(false);
  });

  it('explains that Anki keeps the Default deck', async () => {
    const { client } = collection();
    expect(await deleteDecksReport(client, ['Default'])).toMatch(
      /never deletes its built-in Default/
    );
  });
});

describe('getDeckStatsText', () => {
  it('reports an existing deck that getDeckStats leaves out (hidden empty Default) instead of "Not found"', async () => {
    const client = {
      deck: {
        deckNamesAndIds: vi.fn(async () => ({ Default: 1, Spanish: 22 })),
        // Real AnkiConnect: Default is absent because Anki's due tree hides it while empty.
        getDeckStats: vi.fn(async () => ({
          '22': {
            deck_id: 22,
            name: 'Spanish',
            new_count: 5,
            learn_count: 1,
            review_count: 9,
            total_in_deck: 40,
          },
        })),
      },
      card: { findCards: vi.fn(async () => []) },
    } satisfies DeckStatsClient;
    const text = await getDeckStatsText(client, undefined, ['Default', 'Spanish', 'Nope']);
    expect(text).toContain('Default: 0 total | new 0, learning 0, review 0 (empty; Anki hides');
    expect(text).toContain('Spanish: 40 total | new 5, learning 1, review 9');
    expect(text).toContain('Not found: "Nope"');
    expect(text).not.toContain('"Default"');
    expect(client.card.findCards).toHaveBeenCalledWith({ query: '"deck:Default"' });
  });
});
