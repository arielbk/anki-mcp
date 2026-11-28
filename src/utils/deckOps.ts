import type { YankiConnect } from 'yanki-connect';
import { chunked } from './bulk.js';
import { countDecksUsingConfig, ownPresetName, type DeckLimitsClient } from './deckLimits.js';
import { InputError } from './errors.js';
import { deckSearch, exactDeckSearch } from './search.js';

type DeckConfig = Awaited<ReturnType<YankiConnect['deck']['getDeckConfig']>>;

/** The subset of YankiConnect used by rename and delete, so tests can stub it. */
export interface DeckOpsClient extends DeckLimitsClient {
  deck: DeckLimitsClient['deck'] & {
    createDeck: (params: { deck: string }) => Promise<unknown>;
    changeDeck: (params: { cards: number[]; deck: string }) => Promise<unknown>;
    deleteDecks: (params: { decks: string[]; cardsToo: true }) => Promise<unknown>;
  };
  card: { findCards: (params: { query: string }) => Promise<number[]> };
}

const lower = (s: string) => s.toLowerCase();
const isUnder = (name: string, parent: string) => lower(name).startsWith(`${lower(parent)}::`);
const depth = (name: string) => name.split('::').length;
const q = (s: string) => JSON.stringify(s);

/** " (did you mean "Spanish"?)" when only the case differs, else "". */
function didYouMean(allDecks: string[], name: string): string {
  const match = allDecks.find((d) => lower(d) === lower(name));
  return match ? ` (did you mean ${q(match)}?)` : '';
}

/** Normalises "A :: B" to "A::B" and rejects empty components. */
export function normaliseDeckName(name: string): string {
  const parts = name.split('::').map((p) => p.trim());
  if (parts.some((p) => p === '')) {
    throw new InputError(`invalid deck name ${q(name)}: empty name or empty "::" component`);
  }
  return parts.join('::');
}

export interface RenameStep {
  from: string;
  to: string;
}

export interface RenamePlan {
  oldName: string;
  newName: string;
  /** The deck and its subdecks, parents first. */
  steps: RenameStep[];
  /** Target names that already exist (with their existing spelling). */
  existingTargets: string[];
}

/** Works out which decks a rename touches; pure, so it can be tested without Anki. */
export function planRename(allDecks: string[], oldName: string, rawNewName: string): RenamePlan {
  const newName = normaliseDeckName(rawNewName);
  if (!allDecks.includes(oldName)) {
    throw new InputError(
      `deck ${q(oldName)} was not found${didYouMean(allDecks, oldName)}. Check names with manage_decks list.`
    );
  }
  if (lower(newName) === lower(oldName)) {
    throw new InputError(
      oldName === newName
        ? 'newName is the same as deckName'
        : 'Anki deck names are case-insensitive, so a case-only rename needs two steps: rename to a temporary name first, then to the final name'
    );
  }
  if (isUnder(newName, oldName) || isUnder(oldName, newName)) {
    throw new InputError(
      `can't rename ${q(oldName)} to ${q(newName)}: one is inside the other. Use move_cards for that.`
    );
  }
  const byLower = new Map(allDecks.map((d) => [lower(d), d]));
  const steps = allDecks
    .filter((d) => d === oldName || d.startsWith(`${oldName}::`))
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))
    .map((from) => ({ from, to: newName + from.slice(oldName.length) }));
  const existingTargets = steps
    .map((s) => byLower.get(lower(s.to)))
    .filter((d): d is string => d !== undefined);
  return { oldName, newName, steps, existingTargets };
}

interface StepResult extends RenameStep {
  cards: number;
  configId: number;
  configName: string;
  presetRenamed?: boolean;
}

/**
 * Renames a deck and its subdecks. AnkiConnect has no rename action, so this
 * creates the new decks, gives each the old deck's options preset, moves the
 * cards deck by deck (keeping their scheduling), and deletes the old decks
 * only once they are empty.
 */
export async function renameDeck(
  client: DeckOpsClient,
  oldName: string,
  newName: string
): Promise<string> {
  const plan = planRename(await client.deck.deckNames(), oldName, newName);
  const top = plan.existingTargets.find((d) => lower(d) === lower(plan.newName));
  if (top !== undefined) {
    const existing = await client.card.findCards({ query: deckSearch(top) });
    if (existing.length > 0) {
      throw new InputError(
        `deck ${q(top)} already exists and has ${existing.length} card(s); renaming into it would merge the decks. Pick another name, or use move_cards to merge on purpose.`
      );
    }
  }

  // Read everything before changing anything.
  const steps: Array<StepResult & { ids: number[]; config: DeckConfig }> = [];
  for (const step of plan.steps) {
    const config = (await client.deck.getDeckConfig({ deck: step.from })) as
      (DeckConfig & { dyn?: unknown }) | false;
    if (config === false) throw new Error(`couldn't read the options of ${q(step.from)}`);
    if (config.dyn) {
      throw new InputError(
        `${q(step.from)} is a filtered deck, which can't be recreated through AnkiConnect. Delete or rename it in Anki first.`
      );
    }
    const ids = await client.card.findCards({ query: exactDeckSearch(step.from) });
    steps.push({
      ...step,
      ids,
      config,
      cards: ids.length,
      configId: config.id,
      configName: config.name,
    });
  }

  for (const step of steps) {
    await client.deck.createDeck({ deck: step.to });
    await client.deck.setDeckConfigId({ configId: step.configId, decks: [step.to] });
  }
  for (const step of steps) {
    for (const chunk of chunked(step.ids)) {
      await client.deck.changeDeck({ cards: chunk, deck: step.to });
    }
  }

  const left = await client.card.findCards({ query: deckSearch(plan.oldName) });
  let deleted = false;
  if (left.length === 0) {
    await client.deck.deleteDecks({ decks: [plan.oldName], cardsToo: true });
    deleted = !(await client.deck.deckNames()).includes(plan.oldName);
  }

  // A preset created for the old deck (named after it) follows the new name.
  if (deleted) {
    for (const step of steps) {
      if (step.configId === 1 || step.configName !== ownPresetName(step.from)) continue;
      if ((await countDecksUsingConfig(client, step.configId)) !== 1) continue;
      const saved = await client.deck.saveDeckConfig({
        config: { ...step.config, name: ownPresetName(step.to) },
      });
      if (saved) step.presetRenamed = true;
    }
  }

  const total = steps.reduce((n, s) => n + s.cards, 0);
  const lines = [
    `✓ Renamed ${q(plan.oldName)} → ${q(plan.newName)}: moved ${total} card(s) across ${steps.length} deck(s).`,
    ...steps.map(
      (s) =>
        `  ${q(s.from)} → ${q(s.to)}: ${s.cards} card(s), preset ${q(s.configName)} (ID: ${s.configId})${s.presetRenamed ? ` renamed to ${q(ownPresetName(s.to))}` : ''}`
    ),
    deleted
      ? `Old deck(s) deleted (they were empty after the move).`
      : left.length > 0
        ? `⚠ ${left.length} card(s) still match ${q(plan.oldName)} (added during the rename?), so the old deck was NOT deleted. Move them, then delete it with requireEmpty: true.`
        : `⚠ ${q(plan.oldName)} is empty but still exists (Anki never deletes its built-in Default deck; an empty Default deck is hidden).`,
    "Kept: card scheduling, review history, options presets and limits. Not kept: deck descriptions, and Anki's per-deck 'studied today' counters, so the renamed deck may offer a fresh batch of new cards today.",
  ];
  return lines.join('\n');
}

/**
 * Deletes decks (always with their cards: AnkiConnect can't do otherwise),
 * reporting how many cards each held. With requireEmpty, refuses if any of
 * them has cards.
 */
export async function deleteDecksReport(
  client: DeckOpsClient,
  deckNames: string[],
  requireEmpty = false
): Promise<string> {
  const allDecks = await client.deck.deckNames();
  const names = [...new Set(deckNames)];
  const known = names.filter((n) => allDecks.includes(n));
  const missing = names.filter((n) => !allDecks.includes(n));
  const notFound =
    missing.length > 0
      ? `Not found (nothing deleted for these): ${missing.map((m) => `${q(m)}${didYouMean(allDecks, m)}`).join(', ')}`
      : '';
  if (known.length === 0) {
    throw new InputError(`${notFound}. Check names with manage_decks list.`);
  }

  const counts = new Map<string, number>();
  for (const name of known) {
    counts.set(name, (await client.card.findCards({ query: deckSearch(name) })).length);
  }
  const describe = (name: string) => {
    const subdecks = allDecks.filter((d) => d.startsWith(`${name}::`)).length;
    const n = counts.get(name) ?? 0;
    return `${q(name)} (${n} card${n === 1 ? '' : 's'}${subdecks > 0 ? `, incl. ${subdecks} subdeck(s)` : ''})`;
  };

  if (requireEmpty) {
    const nonEmpty = known.filter((n) => (counts.get(n) ?? 0) > 0);
    if (nonEmpty.length > 0) {
      throw new InputError(
        `requireEmpty: not deleting anything, these decks have cards: ${nonEmpty.map(describe).join(', ')}`
      );
    }
  }

  await client.deck.deleteDecks({ decks: known, cardsToo: true });
  const after = new Set(await client.deck.deckNames());
  const kept = known.filter((n) => after.has(n));
  const gone = known.filter((n) => !after.has(n));
  const lines: string[] = [];
  if (gone.length > 0) lines.push(`✓ Deleted ${gone.map(describe).join(', ')}`);
  for (const name of kept) {
    lines.push(
      name === 'Default'
        ? `"Default" still exists: Anki never deletes its built-in Default deck, but its ${counts.get(name) ?? 0} card(s) were deleted. An empty Default deck is hidden in Anki.`
        : `⚠ ${q(name)} is still listed after deleting; check it in Anki.`
    );
  }
  if (notFound) lines.push(notFound);
  return lines.join('\n');
}
