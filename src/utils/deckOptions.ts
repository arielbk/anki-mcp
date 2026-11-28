import { InputError } from './errors.js';
import {
  decksUsingConfig,
  ensureOwnPreset,
  type DeckConfig,
  type DeckLimitsClient,
} from './deckLimits.js';

/*
 * Named values for the numeric display-order fields of an Anki options preset.
 * Numbers come from Anki's proto/anki/deck_config.proto (DeckConfig.Config
 * enums); labels are the Deck Options UI strings from ftl/core/deck-config.ftl
 * and ts/routes/deck-options/choices.ts. AnkiConnect's getDeckConfig and
 * saveDeckConfig use the legacy (schema 11) JSON keys, which carry the same
 * numbers: newGatherPriority, newSortOrder, reviewOrder, newMix,
 * interdayLearningMix.
 */

interface EnumEntry {
  value: number;
  label: string;
}

const defineEnum = <const T extends Record<string, EnumEntry>>(entries: T) => entries;

/** NewCardGatherPriority: which new cards are pulled into today's queue. */
export const NEW_GATHER_ORDER = defineEnum({
  deck: { value: 0, label: 'Deck' },
  deck_then_random_notes: { value: 5, label: 'Deck, then random notes' },
  ascending_position: { value: 1, label: 'Ascending position' },
  descending_position: { value: 2, label: 'Descending position' },
  random_notes: { value: 3, label: 'Random notes' },
  random_cards: { value: 4, label: 'Random cards' },
});

/** NewCardSortOrder: how the gathered new cards are ordered. */
export const NEW_SORT_ORDER = defineEnum({
  card_type_then_gathered: { value: 0, label: 'Card type, then order gathered' },
  gathered: { value: 1, label: 'Order gathered' },
  card_type_then_random: { value: 2, label: 'Card type, then random' },
  random_note_then_card_type: { value: 3, label: 'Random note, then card type' },
  random: { value: 4, label: 'Random' },
});

/** ReviewCardOrder. Ease orders are shown as difficulty orders when FSRS is on. */
export const REVIEW_ORDER = defineEnum({
  due_date_then_random: { value: 0, label: 'Due date, then random' },
  due_date_then_deck: { value: 1, label: 'Due date, then deck' },
  deck_then_due_date: { value: 2, label: 'Deck, then due date' },
  ascending_intervals: { value: 3, label: 'Ascending intervals' },
  descending_intervals: { value: 4, label: 'Descending intervals' },
  ascending_ease: { value: 5, label: 'Ascending ease (FSRS: Difficult cards first)' },
  descending_ease: { value: 6, label: 'Descending ease (FSRS: Easy cards first)' },
  ascending_retrievability: { value: 7, label: 'Ascending retrievability (FSRS)' },
  descending_retrievability: { value: 11, label: 'Descending retrievability (FSRS)' },
  relative_overdueness: { value: 12, label: 'Relative overdueness' },
  random: { value: 8, label: 'Random' },
  order_added: { value: 9, label: 'Order added' },
  reverse_order_added: { value: 10, label: 'Reverse order added' },
});

/** ReviewMix: how new cards / interday learning cards mix with reviews. */
export const REVIEW_MIX = defineEnum({
  mix_with_reviews: { value: 0, label: 'Mix with reviews' },
  after_reviews: { value: 1, label: 'Show after reviews' },
  before_reviews: { value: 2, label: 'Show before reviews' },
});

/** LeechAction. */
export const LEECH_ACTION = defineEnum({
  suspend: { value: 0, label: 'Suspend card' },
  tag_only: { value: 1, label: 'Tag only' },
});

/** Legacy `new.order` (NewCardInsertOrder): positions given to newly added cards. */
export const NEW_INSERTION_ORDER = defineEnum({
  random: { value: 0, label: 'Random' },
  sequential: { value: 1, label: 'Sequential (oldest cards first)' },
});

type EnumMap = Record<string, EnumEntry>;
const keysOf = <T extends EnumMap>(map: T) =>
  Object.keys(map) as [keyof T & string, ...Array<keyof T & string>];

export const NEW_GATHER_ORDER_NAMES = keysOf(NEW_GATHER_ORDER);
export const NEW_SORT_ORDER_NAMES = keysOf(NEW_SORT_ORDER);
export const REVIEW_ORDER_NAMES = keysOf(REVIEW_ORDER);
export const REVIEW_MIX_NAMES = keysOf(REVIEW_MIX);

/** Name for a stored number, e.g. 3 -> "random_notes"; unknown numbers stay visible. */
export function nameOf(map: EnumMap, value: unknown): string {
  const hit = Object.entries(map).find(([, e]) => e.value === value);
  return hit ? hit[0] : `unknown (${String(value)})`;
}

/** "name (UI label)" for a stored number. */
export function describe(map: EnumMap, value: unknown): string {
  const hit = Object.entries(map).find(([, e]) => e.value === value);
  return hit ? `${hit[0]} (${hit[1].label})` : `unknown (${String(value)})`;
}

/** The fields AnkiConnect round-trips for the v3 scheduler's display order. */
export interface DisplayOrderFields {
  newGatherPriority?: number;
  newSortOrder?: number;
  reviewOrder?: number;
  newMix?: number;
  interdayLearningMix?: number;
}

/** Preset fields that recent Anki versions add but yanki-connect doesn't type. */
export type FullDeckConfig = DeckConfig &
  DisplayOrderFields & {
    buryInterdayLearning?: boolean;
    desiredRetention?: number;
    fsrsWeights?: number[];
    fsrsParams5?: number[];
    fsrsParams6?: number[];
    newPerDayMinimum?: number;
  };

/** The named display-order settings set_display_order accepts. */
export interface DisplayOrder {
  newGatherOrder?: (typeof NEW_GATHER_ORDER_NAMES)[number] | undefined;
  newSortOrder?: (typeof NEW_SORT_ORDER_NAMES)[number] | undefined;
  reviewOrder?: (typeof REVIEW_ORDER_NAMES)[number] | undefined;
  newReviewMix?: (typeof REVIEW_MIX_NAMES)[number] | undefined;
  interdayLearningMix?: (typeof REVIEW_MIX_NAMES)[number] | undefined;
}

/** Each named setting: its enum and the preset field that stores it. */
const DISPLAY_ORDER_FIELDS = {
  newGatherOrder: { map: NEW_GATHER_ORDER, field: 'newGatherPriority' },
  newSortOrder: { map: NEW_SORT_ORDER, field: 'newSortOrder' },
  reviewOrder: { map: REVIEW_ORDER, field: 'reviewOrder' },
  newReviewMix: { map: REVIEW_MIX, field: 'newMix' },
  interdayLearningMix: { map: REVIEW_MIX, field: 'interdayLearningMix' },
} as const satisfies Record<keyof DisplayOrder, { map: EnumMap; field: keyof DisplayOrderFields }>;

/** Learning steps in minutes -> "1m 10m 1h 1d". */
export function formatSteps(minutes: number[] | undefined): string {
  if (!minutes || minutes.length === 0) return 'none';
  const one = (m: number) => {
    const trim = (n: number) => String(Math.round(n * 100) / 100);
    if (m < 1) return `${trim(m * 60)}s`;
    if (m < 60) return `${trim(m)}m`;
    if (m < 1440) return `${trim(m / 60)}h`;
    return `${trim(m / 1440)}d`;
  };
  return minutes.map(one).join(' ');
}

const onOff = (b: boolean | undefined) => (b ? 'on' : 'off');

/** Readable summary of a preset; `sharedBy` lists the decks that use it. */
export function summarizeConfig(deckName: string, raw: DeckConfig, sharedBy: string[]): string {
  const c = raw as FullDeckConfig;
  const others = sharedBy.filter((d) => d !== deckName);
  const shown = others.slice(0, 10);
  const sharing =
    others.length === 0
      ? c.id === 1
        ? 'the built-in Default preset (no other deck uses it now)'
        : 'used only by this deck'
      : `shared with ${others.length} other deck(s): ${shown.join(', ')}${others.length > shown.length ? `, +${others.length - shown.length} more` : ''}`;
  const ints = c.new.ints;
  const fsrsParams = c.fsrsParams6?.length
    ? c.fsrsParams6
    : c.fsrsParams5?.length
      ? c.fsrsParams5
      : (c.fsrsWeights ?? []);

  const lines = [
    `Options for "${deckName}": preset "${c.name}" (ID: ${c.id}), ${sharing}.`,
    `Daily limits: ${c.new.perDay} new/day, ${c.rev.perDay} reviews/day.`,
    `Learning steps: ${formatSteps(c.new.delays)}; graduating interval ${ints[0] ?? '?'}d, easy interval ${ints[1] ?? '?'}d.`,
    `Relearning steps: ${formatSteps(c.lapse.delays)}; minimum interval ${c.lapse.minInt}d.`,
    `Leeches: after ${c.lapse.leechFails} lapses, ${describe(LEECH_ACTION, c.lapse.leechAction)}.`,
    'Display order:',
    `  newGatherOrder: ${describe(NEW_GATHER_ORDER, c.newGatherPriority)}`,
    `  newSortOrder: ${describe(NEW_SORT_ORDER, c.newSortOrder)}`,
    `  newReviewMix: ${describe(REVIEW_MIX, c.newMix)}`,
    `  interdayLearningMix: ${describe(REVIEW_MIX, c.interdayLearningMix)}`,
    `  reviewOrder: ${describe(REVIEW_ORDER, c.reviewOrder)}`,
    `Burying siblings: new ${onOff(c.new.bury)}, reviews ${onOff(c.rev.bury)}, interday learning ${onOff(c.buryInterdayLearning)}.`,
    `Maximum interval: ${c.rev.maxIvl}d. SM-2: starting ease ${(c.new.initialFactor / 1000).toFixed(2)}, easy bonus ${c.rev.ease4}, interval modifier ${c.rev.ivlFct}.`,
    `FSRS: desired retention ${c.desiredRetention ?? '?'}; parameters ${fsrsParams.length ? `trained (${fsrsParams.length} values)` : 'not trained (defaults)'}. Whether FSRS is enabled is a collection-wide setting AnkiConnect doesn't expose.`,
    `New card insertion order (positions for newly added cards; legacy new.order): ${describe(NEW_INSERTION_ORDER, c.new.order)}.`,
    'Change display order with set_display_order, limits with set_limits. Pass raw: true for the full preset JSON.',
  ];
  return lines.join('\n');
}

/** get_config: summary by default, full preset JSON with raw. */
export async function getConfigText(
  client: DeckLimitsClient,
  deckName: string,
  raw = false
): Promise<string> {
  const config = (await client.deck.getDeckConfig({ deck: deckName })) as DeckConfig | false;
  if (config === false) {
    throw new InputError(`deck "${deckName}" was not found (check names with manage_decks list)`);
  }
  if (raw) return `Config for "${deckName}":\n${JSON.stringify(config, null, 2)}`;
  return summarizeConfig(deckName, config, await decksUsingConfig(client, config.id));
}

export interface DisplayOrderChange {
  setting: keyof DisplayOrder;
  from: string;
  to: string;
}

export interface DisplayOrderResult {
  changes: DisplayOrderChange[];
  /** Settings that already had the requested value. */
  unchanged: Array<{ setting: keyof DisplayOrder; value: string }>;
  cloned: boolean;
  previousConfigName: string;
  configId: number;
  configName: string;
}

/**
 * Sets display-order options for one deck with the same safety as
 * setDeckLimits: a shared preset is cloned for the deck first. When every
 * requested value is already set, nothing is written or cloned.
 */
export async function setDisplayOrder(
  client: DeckLimitsClient,
  deckName: string,
  order: DisplayOrder
): Promise<DisplayOrderResult> {
  const requested = (Object.keys(DISPLAY_ORDER_FIELDS) as Array<keyof DisplayOrder>).filter(
    (k) => order[k] !== undefined
  );
  if (requested.length === 0) {
    throw new InputError(
      `set_display_order needs at least one of ${Object.keys(DISPLAY_ORDER_FIELDS).join(', ')}`
    );
  }
  const current = (await client.deck.getDeckConfig({ deck: deckName })) as FullDeckConfig | false;
  if (current === false) {
    throw new InputError(`deck "${deckName}" was not found (check names with manage_decks list)`);
  }
  if (current.newGatherPriority === undefined) {
    throw new Error(
      'this Anki version does not expose display-order options (newGatherPriority) through AnkiConnect; update Anki (2.1.55+)'
    );
  }

  const changes: DisplayOrderChange[] = [];
  const unchanged: DisplayOrderResult['unchanged'] = [];
  const updates: DisplayOrderFields = {};
  for (const setting of requested) {
    const { map, field } = DISPLAY_ORDER_FIELDS[setting];
    const name = order[setting] as string;
    const entry = (map as EnumMap)[name];
    if (!entry) throw new InputError(`unknown ${setting} "${name}"`);
    const before = current[field];
    if (before === entry.value) {
      unchanged.push({ setting, value: name });
    } else {
      changes.push({ setting, from: nameOf(map, before), to: name });
      updates[field] = entry.value;
    }
  }

  if (changes.length === 0) {
    return {
      changes,
      unchanged,
      cloned: false,
      previousConfigName: current.name,
      configId: current.id,
      configName: current.name,
    };
  }

  const own = await ensureOwnPreset(client, deckName);
  const updated = { ...own.config, ...updates } as DeckConfig;
  const saved = await client.deck.saveDeckConfig({ config: updated });
  if (!saved) throw new Error(`AnkiConnect didn't save preset ${updated.id}`);
  return {
    changes,
    unchanged,
    cloned: own.cloned,
    previousConfigName: own.previous.name,
    configId: updated.id,
    configName: updated.name,
  };
}

export function formatDisplayOrder(deckName: string, r: DisplayOrderResult): string {
  if (r.changes.length === 0) {
    const values = r.unchanged.map((u) => `${u.setting} ${u.value}`).join(', ');
    return `No change for "${deckName}": already ${values} (preset "${r.configName}", ID: ${r.configId}).`;
  }
  const how = r.cloned
    ? `cloned from shared preset "${r.previousConfigName}" into new preset "${r.configName}" (ID: ${r.configId}), used only by this deck`
    : `updated preset "${r.configName}" (ID: ${r.configId}), which no other deck uses`;
  const lines = [
    `✓ Display order for "${deckName}" (${how}). Other decks are unchanged.`,
    ...r.changes.map((c) => `  ${c.setting}: ${c.from} → ${c.to}`),
    ...r.unchanged.map((u) => `  ${u.setting}: already ${u.value}`),
  ];
  return lines.join('\n');
}
