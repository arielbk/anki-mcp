import { describe, expect, it, vi } from 'vitest';
import type { DeckConfig, DeckLimitsClient } from '../src/utils/deckLimits.js';
import {
  LEECH_ACTION,
  NEW_GATHER_ORDER,
  NEW_INSERTION_ORDER,
  NEW_SORT_ORDER,
  REVIEW_MIX,
  REVIEW_ORDER,
  formatDisplayOrder,
  formatSteps,
  getConfigText,
  nameOf,
  setDisplayOrder,
} from '../src/utils/deckOptions.js';

const values = (map: Record<string, { value: number }>) =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v.value]));

describe('display-order enums match Anki’s deck_config.proto', () => {
  it('NewCardGatherPriority', () => {
    expect(values(NEW_GATHER_ORDER)).toEqual({
      deck: 0,
      ascending_position: 1,
      descending_position: 2,
      random_notes: 3,
      random_cards: 4,
      deck_then_random_notes: 5,
    });
  });

  it('NewCardSortOrder', () => {
    expect(values(NEW_SORT_ORDER)).toEqual({
      card_type_then_gathered: 0,
      gathered: 1,
      card_type_then_random: 2,
      random_note_then_card_type: 3,
      random: 4,
    });
  });

  it('ReviewCardOrder', () => {
    expect(values(REVIEW_ORDER)).toEqual({
      due_date_then_random: 0,
      due_date_then_deck: 1,
      deck_then_due_date: 2,
      ascending_intervals: 3,
      descending_intervals: 4,
      ascending_ease: 5,
      descending_ease: 6,
      ascending_retrievability: 7,
      random: 8,
      order_added: 9,
      reverse_order_added: 10,
      descending_retrievability: 11,
      relative_overdueness: 12,
    });
  });

  it('ReviewMix, LeechAction and legacy new.order', () => {
    expect(values(REVIEW_MIX)).toEqual({
      mix_with_reviews: 0,
      after_reviews: 1,
      before_reviews: 2,
    });
    expect(values(LEECH_ACTION)).toEqual({ suspend: 0, tag_only: 1 });
    expect(values(NEW_INSERTION_ORDER)).toEqual({ random: 0, sequential: 1 });
  });

  it('values are unique per enum and unknown numbers stay visible', () => {
    for (const map of [NEW_GATHER_ORDER, NEW_SORT_ORDER, REVIEW_ORDER, REVIEW_MIX]) {
      const nums = Object.values(map).map((e) => e.value);
      expect(new Set(nums).size).toBe(nums.length);
    }
    expect(nameOf(REVIEW_ORDER, 99)).toBe('unknown (99)');
  });
});

describe('formatSteps', () => {
  it('formats minutes as s/m/h/d', () => {
    expect(formatSteps([0.5, 1, 10, 90, 1440, 2880])).toBe('30s 1m 10m 1.5h 1d 2d');
    expect(formatSteps([])).toBe('none');
  });
});

// ---------------------------------------------------------------------------

function makeConfig(id: number, name: string, over: Record<string, unknown> = {}): DeckConfig {
  return {
    id,
    name,
    new: {
      perDay: 20,
      delays: [1, 10],
      ints: [1, 4, 0],
      order: 1,
      bury: false,
      initialFactor: 2500,
    },
    rev: { perDay: 200, bury: true, maxIvl: 36500, ease4: 1.3, ivlFct: 1 },
    lapse: { delays: [10], leechAction: 1, leechFails: 8, minInt: 1, mult: 0 },
    newGatherPriority: 0,
    newSortOrder: 0,
    reviewOrder: 0,
    newMix: 0,
    interdayLearningMix: 0,
    buryInterdayLearning: false,
    desiredRetention: 0.9,
    fsrsParams6: [0.2, 1.2, 3.1],
    ...over,
  } as unknown as DeckConfig;
}

/** In-memory presets; never talks to a real Anki. */
function mockClient(decks: Record<string, number>, presets: DeckConfig[]) {
  const configs = new Map(presets.map((p) => [p.id, p]));
  const deckToConfig = new Map(Object.entries(decks));
  const configFor = (deck: string) => {
    const id = deckToConfig.get(deck);
    return id === undefined ? false : configs.get(id);
  };
  let nextId = 100;
  const client = {
    deck: {
      getDeckConfig: vi.fn(async ({ deck }: { deck: string }) => configFor(deck) as DeckConfig),
      deckNames: vi.fn(async () => [...deckToConfig.keys()]),
      cloneDeckConfigId: vi.fn(async ({ cloneFrom, name }: { cloneFrom: number; name: string }) => {
        const source = configs.get(cloneFrom);
        if (!source) return false as const;
        const id = nextId++;
        configs.set(id, { ...structuredClone(source), id, name });
        return id;
      }),
      setDeckConfigId: vi.fn(
        async ({ configId, decks: ds }: { configId: number; decks: string[] }) => {
          ds.forEach((d) => deckToConfig.set(d, configId));
          return true;
        }
      ),
      saveDeckConfig: vi.fn(async ({ config }: { config: DeckConfig }) => {
        configs.set(config.id, config);
        return true;
      }),
    },
    miscellaneous: {
      multi: vi.fn(async ({ actions }: { actions: Array<{ params: { deck: string } }> }) =>
        actions.map((a) => ({ result: configFor(a.params.deck), error: null }))
      ),
    },
  } satisfies DeckLimitsClient;
  const field = (id: number, key: string) =>
    (configs.get(id) as unknown as Record<string, unknown>)[key];
  return { client, configs, field };
}

describe('get_config', () => {
  it('summarizes with named enums, sharing decks and no FSRS weights', async () => {
    const { client } = mockClient({ Spanish: 7, French: 7, Other: 1 }, [
      makeConfig(7, 'Languages', { newGatherPriority: 3, reviewOrder: 12, newMix: 1 }),
      makeConfig(1, 'Default'),
    ]);
    const text = await getConfigText(client, 'Spanish');
    expect(text).toContain('preset "Languages" (ID: 7), shared with 1 other deck(s): French.');
    expect(text).toContain('Daily limits: 20 new/day, 200 reviews/day.');
    expect(text).toContain('Learning steps: 1m 10m; graduating interval 1d, easy interval 4d.');
    expect(text).toContain('newGatherOrder: random_notes (Random notes)');
    expect(text).toContain(
      'newSortOrder: card_type_then_gathered (Card type, then order gathered)'
    );
    expect(text).toContain('newReviewMix: after_reviews (Show after reviews)');
    expect(text).toContain('reviewOrder: relative_overdueness (Relative overdueness)');
    expect(text).toContain('Leeches: after 8 lapses, tag_only (Tag only).');
    expect(text).toContain('Burying siblings: new off, reviews on, interday learning off.');
    expect(text).toContain('parameters trained (3 values)');
    expect(text).toContain('sequential (Sequential (oldest cards first))');
    expect(text).not.toContain('0.2');
  });

  it('returns the full JSON with raw and reports unknown decks', async () => {
    const { client } = mockClient({ Spanish: 1 }, [makeConfig(1, 'Default')]);
    const raw = await getConfigText(client, 'Spanish', true);
    expect(raw).toContain('"fsrsParams6"');
    await expect(getConfigText(client, 'Nope')).rejects.toThrow(/not found/);
  });
});

describe('setDisplayOrder', () => {
  it('clones a shared preset and leaves other decks alone', async () => {
    const { client, field } = mockClient({ Spanish: 7, French: 7 }, [makeConfig(7, 'Languages')]);
    const result = await setDisplayOrder(client, 'Spanish', {
      newGatherOrder: 'random_notes',
      reviewOrder: 'due_date_then_random',
    });
    expect(result).toMatchObject({ cloned: true, configId: 100, configName: 'Spanish' });
    expect(result.changes).toEqual([
      { setting: 'newGatherOrder', from: 'deck', to: 'random_notes' },
    ]);
    expect(result.unchanged).toEqual([{ setting: 'reviewOrder', value: 'due_date_then_random' }]);
    expect(field(100, 'newGatherPriority')).toBe(3);
    expect(field(7, 'newGatherPriority')).toBe(0);
    // Display order leaves the legacy insertion order alone.
    expect((field(100, 'new') as { order: number }).order).toBe(1);
    const text = formatDisplayOrder('Spanish', result);
    expect(text).toContain('cloned from shared preset "Languages" into new preset "Spanish"');
    expect(text).toContain('newGatherOrder: deck → random_notes');
    expect(text).toContain('reviewOrder: already due_date_then_random');
  });

  it('always clones the built-in Default preset', async () => {
    const { client, field } = mockClient({ Spanish: 1 }, [makeConfig(1, 'Default')]);
    const result = await setDisplayOrder(client, 'Spanish', { newSortOrder: 'random' });
    expect(result.cloned).toBe(true);
    expect(field(1, 'newSortOrder')).toBe(0);
    expect(field(100, 'newSortOrder')).toBe(4);
  });

  it('updates a preset only this deck uses in place', async () => {
    const { client, field } = mockClient({ Spanish: 7, French: 1 }, [
      makeConfig(7, 'Spanish'),
      makeConfig(1, 'Default'),
    ]);
    const result = await setDisplayOrder(client, 'Spanish', {
      newReviewMix: 'before_reviews',
      interdayLearningMix: 'after_reviews',
      reviewOrder: 'ascending_retrievability',
    });
    expect(result.cloned).toBe(false);
    expect(client.deck.cloneDeckConfigId).not.toHaveBeenCalled();
    expect(field(7, 'newMix')).toBe(2);
    expect(field(7, 'interdayLearningMix')).toBe(1);
    expect(field(7, 'reviewOrder')).toBe(7);
    expect(formatDisplayOrder('Spanish', result)).toContain('updated preset "Spanish" (ID: 7)');
  });

  it('writes and clones nothing when every value is already set', async () => {
    const { client } = mockClient({ Spanish: 1 }, [makeConfig(1, 'Default')]);
    const result = await setDisplayOrder(client, 'Spanish', { newGatherOrder: 'deck' });
    expect(result.cloned).toBe(false);
    expect(client.deck.cloneDeckConfigId).not.toHaveBeenCalled();
    expect(client.deck.saveDeckConfig).not.toHaveBeenCalled();
    expect(formatDisplayOrder('Spanish', result)).toMatch(/^No change for "Spanish"/);
  });

  it('rejects empty requests, unknown decks and old Anki versions', async () => {
    const { client } = mockClient({ Old: 2 }, [
      makeConfig(2, 'Old', { newGatherPriority: undefined }),
    ]);
    await expect(setDisplayOrder(client, 'Old', {})).rejects.toThrow(/at least one/);
    await expect(setDisplayOrder(client, 'Nope', { newSortOrder: 'random' })).rejects.toThrow(
      /not found/
    );
    await expect(setDisplayOrder(client, 'Old', { newSortOrder: 'random' })).rejects.toThrow(
      /Anki version/
    );
  });
});
