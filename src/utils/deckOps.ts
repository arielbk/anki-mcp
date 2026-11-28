import type { YankiConnect } from 'yanki-connect';
import { chunked } from './bulk.js';
import { countDecksUsingConfig, ownPresetName, type DeckLimitsClient } from './deckLimits.js';
import { InputError, errorMessage } from './errors.js';
import { deckIdSearch, subtreeDeckIds } from './search.js';

type DeckConfig = Awaited<ReturnType<YankiConnect['deck']['getDeckConfig']>>;

/** The subset of YankiConnect used by rename and delete, so tests can stub it. */
export interface DeckOpsClient extends DeckLimitsClient {
  deck: DeckLimitsClient['deck'] & {
    createDeck: (params: { deck: string }) => Promise<unknown>;
    changeDeck: (params: { cards: number[]; deck: string }) => Promise<unknown>;
    deleteDecks: (params: { decks: string[]; cardsToo: true }) => Promise<unknown>;
    deckNamesAndIds: () => Promise<Record<string, number>>;
  };
  card: { findCards: (params: { query: string }) => Promise<number[]> };
}

const lower = (s: string) => s.toLowerCase();
const isUnder = (name: string, parent: string) => lower(name).startsWith(`${lower(parent)}::`);
const depth = (name: string) => name.split('::').length;
const q = (s: string) => JSON.stringify(s);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** True for a filtered (dynamic) deck's getDeckConfig result: Anki returns the deck itself, with `dyn` set. */
export function isFilteredConfig(config: unknown): boolean {
  return (
    config !== null && typeof config === 'object' && Boolean((config as { dyn?: unknown }).dyn)
  );
}

/** multi wraps each result as { result, error }. */
function multiResult(item: unknown): unknown {
  return item !== null && typeof item === 'object' && 'result' in item
    ? (item as { result: unknown }).result
    : item;
}

/** Which of `decks` are filtered decks (one multi request). */
async function filteredDecks(client: DeckOpsClient, decks: string[]): Promise<Set<string>> {
  if (decks.length === 0) return new Set();
  const results = await client.miscellaneous.multi({
    actions: decks.map((deck) => ({ action: 'getDeckConfig' as const, params: { deck } })),
  });
  return new Set(decks.filter((_, i) => isFilteredConfig(multiResult(results[i]))));
}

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
  /** The name Anki actually stored for `to` (it may normalise the name). */
  actual: string;
  cards: number;
  configId: number;
  configName: string;
  presetRenamed?: boolean;
}

/** What a rename has written so far, for an honest error if it stops partway. */
interface RenameProgress {
  created: string[];
  presets: string[];
  moved: Array<{ from: string; to: string; cards: number }>;
}

function renameFailure(oldName: string, progress: RenameProgress, error: unknown): Error {
  const done: string[] = [];
  if (progress.created.length > 0) done.push(`created ${progress.created.map(q).join(', ')}`);
  if (progress.presets.length > 0) {
    done.push(`assigned the old presets to ${progress.presets.map(q).join(', ')}`);
  }
  const moved = progress.moved.filter((m) => m.cards > 0);
  done.push(
    moved.length > 0
      ? `moved ${moved.map((m) => `${plural(m.cards, 'card')} ${q(m.from)} → ${q(m.to)}`).join(', ')}`
      : 'moved no cards'
  );
  return new Error(
    `rename stopped partway: ${errorMessage(error)}. Already done: ${done.join('; ')}. The old deck ${q(oldName)} was left in place (nothing was deleted), with any cards that weren't moved. Check both decks in Anki, then move the rest with move_cards or delete the new deck(s).`,
    { cause: error }
  );
}

/**
 * Finds the name Anki stored for a deck created as `requested`: createDeck
 * returns the deck ID, and Anki may normalise the name (e.g. Unicode).
 */
function storedName(
  idsByName: Record<string, number>,
  requested: string,
  createdId: unknown
): string {
  const byId = Object.entries(idsByName).find(([, id]) => id === createdId);
  if (byId) return byId[0];
  const byName = Object.keys(idsByName).find((n) => lower(n) === lower(requested));
  if (byName !== undefined) return byName;
  throw new Error(`created deck ${q(requested)}, but couldn't find it in the deck list afterwards`);
}

/**
 * Renames a deck and its subdecks. AnkiConnect has no rename action, so this
 * creates the new decks, gives each the old deck's options preset, moves the
 * cards deck by deck (keeping their scheduling), and deletes the old decks
 * only once they are empty. Cards are found by deck ID, never by name: a deck
 * named "filtered" or "current" can't be searched with `deck:`.
 */
export async function renameDeck(
  client: DeckOpsClient,
  oldName: string,
  newName: string
): Promise<string> {
  const idsByName = await client.deck.deckNamesAndIds();
  const plan = planRename(Object.keys(idsByName), oldName, newName);
  const top = plan.existingTargets.find((d) => lower(d) === lower(plan.newName));
  if (top !== undefined) {
    const existing = await client.card.findCards({
      query: deckIdSearch(subtreeDeckIds(idsByName, top)),
    });
    if (existing.length > 0) {
      throw new InputError(
        `deck ${q(top)} already exists and has ${existing.length} card(s); renaming into it would merge the decks. Pick another name, or use move_cards to merge on purpose.`
      );
    }
  }

  // Read everything before changing anything.
  const steps: Array<StepResult & { ids: number[]; config: DeckConfig }> = [];
  for (const step of plan.steps) {
    const config = (await client.deck.getDeckConfig({ deck: step.from })) as DeckConfig | false;
    if (config === false) throw new Error(`couldn't read the options of ${q(step.from)}`);
    if (isFilteredConfig(config)) {
      throw new InputError(
        `${q(step.from)} is a filtered deck, which can't be recreated through AnkiConnect. Delete or rename it in Anki first.`
      );
    }
    const ids = await client.card.findCards({ query: deckIdSearch([idsByName[step.from]!]) });
    steps.push({
      ...step,
      actual: step.to,
      ids,
      config,
      cards: ids.length,
      configId: config.id,
      configName: config.name,
    });
  }

  const progress: RenameProgress = { created: [], presets: [], moved: [] };
  try {
    const createdIds: unknown[] = [];
    for (const step of steps) {
      createdIds.push(await client.deck.createDeck({ deck: step.to }));
      progress.created.push(step.to);
    }
    const afterCreate = await client.deck.deckNamesAndIds();
    steps.forEach((step, i) => {
      step.actual = storedName(afterCreate, step.to, createdIds[i]);
      progress.created[i] = step.actual;
    });
    for (const step of steps) {
      const ok = await client.deck.setDeckConfigId({
        configId: step.configId,
        decks: [step.actual],
      });
      if (!ok) {
        throw new Error(
          `Anki didn't apply preset ${q(step.configName)} (ID: ${step.configId}) to ${q(step.actual)}`
        );
      }
      progress.presets.push(step.actual);
    }
    for (const step of steps) {
      const moved = { from: step.from, to: step.actual, cards: 0 };
      progress.moved.push(moved);
      for (const chunk of chunked(step.ids)) {
        await client.deck.changeDeck({ cards: chunk, deck: step.actual });
        moved.cards += chunk.length;
      }
    }
  } catch (error) {
    throw renameFailure(plan.oldName, progress, error);
  }

  const left = await client.card.findCards({
    query: deckIdSearch(subtreeDeckIds(await client.deck.deckNamesAndIds(), plan.oldName)),
  });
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
        config: { ...step.config, name: ownPresetName(step.actual) },
      });
      if (saved) step.presetRenamed = true;
    }
  }

  const newTop = steps[0]?.actual ?? plan.newName;
  const total = steps.reduce((n, s) => n + s.cards, 0);
  const lines = [
    `✓ Renamed ${q(plan.oldName)} → ${q(newTop)}: moved ${total} card(s) across ${steps.length} deck(s).`,
    ...steps.map(
      (s) =>
        `  ${q(s.from)} → ${q(s.actual)}: ${s.cards} card(s), preset ${q(s.configName)} (ID: ${s.configId})${s.presetRenamed ? ` renamed to ${q(ownPresetName(s.actual))}` : ''}`
    ),
    deleted
      ? `Old deck(s) deleted (they were empty after the move).`
      : left.length > 0
        ? `⚠ ${left.length} card(s) are still in ${q(plan.oldName)} or its subdecks (added during the rename?), so the old deck was NOT deleted. Move them, then delete it with requireEmpty: true.`
        : `⚠ ${q(plan.oldName)} is empty but still exists (Anki never deletes its built-in Default deck; an empty Default deck is hidden).`,
    "Kept: card scheduling, review history, options presets and limits. Not kept: deck descriptions, and Anki's per-deck 'studied today' counters, so the renamed deck may offer a fresh batch of new cards today.",
  ];
  return lines.join('\n');
}

interface DeleteCounts {
  /** Cards in the deck and its regular subdecks: deleted with them. */
  cards: number;
  /** Cards sitting in filtered decks of the tree: Anki returns them to their home decks. */
  returned: number;
  filtered: boolean;
  subdecks: number;
}

/**
 * Deletes decks (always with their cards: AnkiConnect can't do otherwise),
 * reporting how many cards each held. Deleting a filtered deck doesn't delete
 * its cards: Anki returns them to their home decks, so those are reported
 * separately and don't count against requireEmpty. With requireEmpty,
 * refuses if any of the decks has cards that would be deleted.
 */
export async function deleteDecksReport(
  client: DeckOpsClient,
  deckNames: string[],
  requireEmpty = false
): Promise<string> {
  const idsByName = await client.deck.deckNamesAndIds();
  const allDecks = Object.keys(idsByName);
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

  const inTree = (d: string, root: string) => d === root || d.startsWith(`${root}::`);
  const involved = allDecks.filter((d) => known.some((k) => inTree(d, k)));
  const filtered = await filteredDecks(client, involved);

  const counts = new Map<string, DeleteCounts>();
  for (const name of known) {
    const tree = allDecks.filter((d) => inTree(d, name));
    const regularIds = tree.filter((d) => !filtered.has(d)).map((d) => idsByName[d]!);
    const filteredIds = tree.filter((d) => filtered.has(d)).map((d) => idsByName[d]!);
    const deletedCards =
      regularIds.length > 0 ? await client.card.findCards({ query: deckIdSearch(regularIds) }) : [];
    const inFiltered =
      filteredIds.length > 0
        ? await client.card.findCards({ query: deckIdSearch(filteredIds) })
        : [];
    const deletedSet = new Set(deletedCards);
    counts.set(name, {
      cards: deletedCards.length,
      returned: inFiltered.filter((id) => !deletedSet.has(id)).length,
      filtered: filtered.has(name),
      subdecks: tree.length - 1,
    });
  }
  const describe = (name: string) => {
    const c = counts.get(name)!;
    const returned = `${plural(c.returned, 'card')} returned to their home decks`;
    if (c.filtered && c.subdecks === 0) return `${q(name)} (filtered deck; ${returned})`;
    const parts = [plural(c.cards, 'card')];
    if (c.subdecks > 0) parts.push(`incl. ${c.subdecks} subdeck(s)`);
    let text = `${q(name)} (${c.filtered ? 'filtered deck; ' : ''}${parts.join(', ')}`;
    if (c.returned > 0) text += `; ${returned} from filtered decks`;
    return `${text})`;
  };

  if (requireEmpty) {
    const nonEmpty = known.filter((n) => counts.get(n)!.cards > 0);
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
        ? `"Default" still exists: Anki never deletes its built-in Default deck, but its ${counts.get(name)!.cards} card(s) were deleted. An empty Default deck is hidden in Anki.`
        : `⚠ ${q(name)} is still listed after deleting; check it in Anki.`
    );
  }
  if (notFound) lines.push(notFound);
  return lines.join('\n');
}
