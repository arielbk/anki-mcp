import { describe, expect, it, vi } from 'vitest';
import {
  deleteDecksReport,
  planRename,
  renameDeck,
  type DeckOpsClient,
} from '../src/utils/deckOps.js';
import { getDeckStatsText, type DeckStatsClient } from '../src/utils/deckStats.js';

type Config = Awaited<ReturnType<DeckOpsClient['deck']['getDeckConfig']>>;

/**
 * In-memory collection that understands the search deckOps generates
 * ("did:1,2"). Deck names are case-insensitive like Anki's, `normalise`
 * mimics Anki rewriting a name on createDeck, and setDeckConfigId returns
 * false for unknown names like AnkiConnect. Never talks to a real Anki.
 */
function fakeAnki(init: {
  decks: Record<string, number>; // deck -> config ID
  cards: Record<number, string>; // card ID -> deck
  configs: Array<{ id: number; name: string; dyn?: boolean }>;
  /** Card ID -> home deck, for cards sitting in a filtered deck. */
  homes?: Record<number, string>;
  normalise?: (name: string) => string;
}) {
  const decks = new Map(Object.entries(init.decks));
  let nextId = 100;
  const deckIds = new Map([...decks.keys()].map((d) => [d, nextId++]));
  const cards = new Map(Object.entries(init.cards).map(([id, d]) => [Number(id), d]));
  const homes = new Map(Object.entries(init.homes ?? {}).map(([id, d]) => [Number(id), d]));
  const configs = new Map(init.configs.map((c) => [c.id, c as unknown as Config]));
  const isDyn = (deck: string) =>
    Boolean((configs.get(decks.get(deck) ?? -1) as { dyn?: boolean } | undefined)?.dyn);
  const inTree = (deck: string, root: string) =>
    deck.toLowerCase() === root.toLowerCase() ||
    deck.toLowerCase().startsWith(`${root.toLowerCase()}::`);
  const existing = (name: string) =>
    [...decks.keys()].find((d) => d.toLowerCase() === name.toLowerCase());
  const findCards = vi.fn(async ({ query }: { query: string }) => {
    const m = /^did:(\d+(?:,\d+)*)$/.exec(query);
    if (!m) throw new Error(`fake can't parse ${query}`);
    const wanted = new Set(m[1]!.split(',').map(Number));
    return [...cards.entries()]
      .filter(([, d]) => wanted.has(deckIds.get(d) ?? -1))
      .map(([id]) => id);
  });
  const client = {
    card: { findCards },
    deck: {
      deckNames: vi.fn(async () => [...decks.keys()]),
      deckNamesAndIds: vi.fn(async () => Object.fromEntries(deckIds)),
      createDeck: vi.fn(async ({ deck }: { deck: string }) => {
        const parts = (init.normalise ?? ((n: string) => n))(deck).split('::');
        for (let i = 1; i <= parts.length; i++) {
          const name = parts.slice(0, i).join('::');
          if (existing(name) === undefined) {
            decks.set(name, 1);
            deckIds.set(name, nextId++);
          }
        }
        return deckIds.get(existing(parts.join('::'))!)!;
      }),
      changeDeck: vi.fn(async ({ cards: ids, deck }: { cards: number[]; deck: string }) => {
        ids.forEach((id) => cards.set(id, deck));
        return null;
      }),
      deleteDecks: vi.fn(async ({ decks: names }: { decks: string[] }) => {
        for (const name of names) {
          const tree = [...decks.keys()].filter((d) => inTree(d, name));
          // Anki empties filtered decks first: their cards go back home.
          for (const [id, d] of [...cards.entries()]) {
            if (tree.includes(d) && isDyn(d)) cards.set(id, homes.get(id)!);
          }
          for (const d of tree) {
            if (d !== 'Default') {
              decks.delete(d);
              deckIds.delete(d);
            }
          }
          for (const [id, d] of [...cards.entries()]) if (tree.includes(d)) cards.delete(id);
        }
        return null;
      }),
      getDeckConfig: vi.fn(async ({ deck }: { deck: string }) => {
        const id = decks.get(deck);
        return (id === undefined ? false : configs.get(id)) as Config;
      }),
      setDeckConfigId: vi.fn(
        async ({ configId, decks: names }: { configId: number; decks: string[] }) => {
          if (names.some((d) => !decks.has(d))) return false;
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
  return { client, decks, deckIds, cards, configs };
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
    // Cards are found by deck ID, never by (escaped) name.
    expect(client.card.findCards.mock.calls.every(([{ query }]) => query.startsWith('did:'))).toBe(
      true
    );
  });

  it('renames decks literally named "filtered" and "current"', async () => {
    const { client, decks, cards } = fakeAnki({
      decks: { Default: 1, filtered: 1, 'filtered::current': 1, Other: 1 },
      cards: { 1: 'filtered', 2: 'filtered::current', 3: 'Other' },
      configs: [{ id: 1, name: 'Default' }],
    });
    const text = await renameDeck(client, 'filtered', 'Renamed');
    expect([...decks.keys()].sort()).toEqual(['Default', 'Other', 'Renamed', 'Renamed::current']);
    expect(cards.get(1)).toBe('Renamed');
    expect(cards.get(2)).toBe('Renamed::current');
    expect(cards.get(3)).toBe('Other');
    expect(text).toContain('moved 2 card(s) across 2 deck(s)');
    expect(text).toContain('Old deck(s) deleted');
  });

  it('uses the name Anki actually stored when it normalises the new name', async () => {
    const { client, decks, cards } = fakeAnki({
      decks: { Default: 1, Old: 50 },
      cards: { 1: 'Old' },
      configs: [
        { id: 1, name: 'Default' },
        { id: 50, name: 'Shared' },
      ],
      normalise: (n) => n.normalize('NFC'),
    });
    const text = await renameDeck(client, 'Old', 'Cafe\u0301');
    expect(client.deck.setDeckConfigId).toHaveBeenCalledWith({ configId: 50, decks: ['Café'] });
    expect(decks.get('Café')).toBe(50);
    expect(cards.get(1)).toBe('Café');
    expect(text).toContain('→ "Café"');
  });

  it('stops before moving cards if Anki does not apply the preset, and says so', async () => {
    const { client, decks, cards } = collection();
    client.deck.setDeckConfigId.mockResolvedValue(false);
    const error = await renameDeck(client, 'Interview prep', 'Engineering').catch((e) => e);
    expect(error.message).toMatch(
      /didn't apply preset "Interview prep" \(ID: 50\) to "Engineering"/
    );
    expect(error.message).toContain('Already done: created "Engineering", "Engineering::SQL_*"');
    expect(error.message).toContain('moved no cards');
    expect(error.message).toContain('old deck "Interview prep" was left in place');
    expect(client.deck.changeDeck).not.toHaveBeenCalled();
    expect(client.deck.deleteDecks).not.toHaveBeenCalled();
    expect(decks.has('Interview prep')).toBe(true);
    expect(cards.get(1)).toBe('Interview prep');
  });

  it('reports what was already moved when a move fails partway', async () => {
    const { client, decks } = collection();
    const real = client.deck.changeDeck.getMockImplementation()!;
    client.deck.changeDeck
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new Error('collection is locked'));
    const error = await renameDeck(client, 'Interview prep', 'Engineering').catch((e) => e);
    expect(error.message).toMatch(/^rename stopped partway: collection is locked\./);
    expect(error.message).toContain('moved 2 cards "Interview prep" → "Engineering"');
    expect(error.message).toContain('old deck "Interview prep" was left in place');
    expect(error.cause).toBeInstanceOf(Error);
    expect(client.deck.deleteDecks).not.toHaveBeenCalled();
    expect(decks.has('Interview prep::SQL_*')).toBe(true);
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

  it('counts a deck literally named "filtered" by ID, so requireEmpty protects it', async () => {
    const { client, decks } = fakeAnki({
      decks: { Default: 1, filtered: 1, current: 1 },
      cards: { 1: 'filtered', 2: 'filtered', 3: 'current' },
      configs: [{ id: 1, name: 'Default' }],
    });
    await expect(deleteDecksReport(client, ['filtered', 'current'], true)).rejects.toThrow(
      /"filtered" \(2 cards\), "current" \(1 card\)/
    );
    expect(decks.has('filtered')).toBe(true);
    expect(await deleteDecksReport(client, ['filtered'])).toBe('✓ Deleted "filtered" (2 cards)');
  });

  it('reports cards of a filtered deck as returned home, and requireEmpty allows it', async () => {
    const { client, cards } = fakeAnki({
      decks: { Default: 1, Home: 1, Cram: 9 },
      cards: { 1: 'Cram', 2: 'Cram', 3: 'Home' },
      homes: { 1: 'Home', 2: 'Home' },
      configs: [
        { id: 1, name: 'Default' },
        { id: 9, name: 'Cram', dyn: true },
      ],
    });
    expect(await deleteDecksReport(client, ['Cram'], true)).toBe(
      '✓ Deleted "Cram" (filtered deck; 2 cards returned to their home decks)'
    );
    expect([...cards.values()]).toEqual(['Home', 'Home', 'Home']);
  });

  it('separates deleted cards from those returned home by a filtered subdeck', async () => {
    const { client } = fakeAnki({
      decks: { Default: 1, Home: 1, A: 1, 'A::Cram': 9 },
      cards: { 1: 'A', 2: 'A::Cram' },
      homes: { 2: 'Home' },
      configs: [
        { id: 1, name: 'Default' },
        { id: 9, name: 'Cram', dyn: true },
      ],
    });
    await expect(deleteDecksReport(client, ['A'], true)).rejects.toThrow(/"A" \(1 card/);
    expect(await deleteDecksReport(client, ['A'])).toBe(
      '✓ Deleted "A" (1 card, incl. 1 subdeck(s); 1 card returned to their home decks from filtered decks)'
    );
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
    expect(client.card.findCards).toHaveBeenCalledWith({ query: 'did:1' });
  });
});
