import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  cardReviews,
  collectionStats,
  deckOverview,
  reviewsByDay,
  troubleCards,
} from '../analytics/scopes.js';
import { assertDeckExists } from '../analytics/anki.js';
import { ankiClient } from '../utils/ankiClient.js';
import {
  DEFAULT_CHUNK_SIZE,
  formatBatchReport,
  resolveNotes,
  runBatch,
  type NoteInput,
} from '../utils/batch.js';
import { assertDryRunSupported, cardsByDeck, runBulk } from '../utils/bulk.js';
import { formatDeckLimits, setDeckLimits } from '../utils/deckLimits.js';
import {
  NEW_GATHER_ORDER_NAMES,
  NEW_SORT_ORDER_NAMES,
  REVIEW_MIX_NAMES,
  REVIEW_ORDER_NAMES,
  formatDisplayOrder,
  getConfigText,
  setDisplayOrder,
} from '../utils/deckOptions.js';
import { deleteDecksReport, renameDeck } from '../utils/deckOps.js';
import { getDeckStatsText } from '../utils/deckStats.js';
import { InputError, errorMessage, explainWriteFailure } from '../utils/errors.js';
import {
  DEFAULT_MAX_FIELD_CHARS,
  GROUP_BY_KEYS,
  INCLUDE_KEYS,
  runFind,
  type FindClient,
} from '../utils/find.js';
import { readNotesFile, resolveFilePath } from '../utils/notesFile.js';
import { repositionNewCards, type RepositionClient } from '../utils/reposition.js';
import {
  DESCRIPTIONS,
  DESTRUCTIVE_WRITE,
  DESTRUCTIVE_WRITE_OPEN_WORLD,
  READ_ONLY,
} from './descriptions.js';

/**
 * MIME type mapping for common media file extensions
 */
const MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  pdf: 'application/pdf',
};

/**
 * Builds the error thrown by a tool. For write operations it pings
 * AnkiConnect so the message says whether Anki is down or rejected the
 * request.
 */
async function toolError(tool: string, error: unknown, isWrite: boolean): Promise<Error> {
  const message = isWrite ? await explainWriteFailure(ankiClient, error) : errorMessage(error);
  return new Error(`${tool} failed: ${message}`);
}

const noteSchema = z.object({
  deckName: z.string().optional().describe('Overrides the top-level deckName for this note'),
  modelName: z.string().optional().describe('Overrides the top-level modelName for this note'),
  fields: z
    .record(z.string(), z.string())
    .describe('Field name -> value (HTML allowed), e.g. { "Front": "...", "Back": "..." }'),
  tags: z.array(z.string()).optional().describe('Added to the top-level tags'),
});

/**
 * Register consolidated, high-level tools with the MCP server
 * Following MCP best practices: domain-aware, intentional tool design
 * instead of exposing every low-level API endpoint
 */
export function registerConsolidatedTools(server: McpServer) {
  /**
   * TOOL 1: manage_flashcards
   * High-level flashcard (note/card) management
   * Covers: create, update, delete, find, tag operations
   */
  server.registerTool(
    'manage_flashcards',
    {
      title: 'Manage flashcards',
      description: DESCRIPTIONS.manage_flashcards,
      annotations: DESTRUCTIVE_WRITE,
      inputSchema: z.object({
        operation: z
          .enum([
            'create',
            'create_batch',
            'update',
            'delete',
            'find',
            'get_info',
            'add_tags',
            'remove_tags',
            'clear_empty',
          ])
          .describe('Which operation to run; see the tool description for required parameters'),

        // create / create_batch
        deckName: z
          .string()
          .optional()
          .describe(
            'create: target deck (required). create_batch: default deck for notes without their own deckName'
          ),
        modelName: z
          .string()
          .optional()
          .describe(
            'create: note type (required), e.g. "Basic". create_batch: default note type for notes without their own. Use manage_models list for field names'
          ),
        fields: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'create/update: field name -> value (HTML allowed). Names must match the note type, e.g. { "Front": "...", "Back": "..." }'
          ),
        tags: z
          .array(z.string())
          .optional()
          .describe(
            "create: tags for the note. create_batch: added to every note. update: replaces the note's tags. add_tags/remove_tags: tags to add/remove"
          ),

        // create_batch
        notes: z
          .array(noteSchema)
          .optional()
          .describe('create_batch: notes to add (or use filePath instead)'),
        filePath: z
          .string()
          .optional()
          .describe(
            'create_batch: absolute path to a .json (array of notes like `notes`), .csv or .tsv file. CSV/TSV: header row = field names, plus optional "tags" (space-separated), "deck" and "model" columns. Use instead of notes'
          ),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            'create_batch: validate every note and report problems without writing anything. add_tags/remove_tags: report how many notes match (and sample IDs) without changing them. Rejected for other operations'
          ),
        chunkSize: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe(`create_batch: notes per AnkiConnect request (default ${DEFAULT_CHUNK_SIZE})`),
        allowDuplicate: z
          .boolean()
          .optional()
          .describe(
            'create/create_batch: add notes even if the first field duplicates an existing note (default false)'
          ),
        duplicateScope: z
          .enum(['deck', 'collection'])
          .optional()
          .describe(
            'create/create_batch: where to look for duplicates: "collection" (default) or only the target "deck"'
          ),

        // update / delete / tags
        noteId: z.number().optional().describe('update: ID of the note to change'),
        noteIds: z
          .array(z.number())
          .optional()
          .describe(
            'delete/add_tags/remove_tags: note IDs to act on (add_tags/remove_tags: or use query)'
          ),

        // find
        query: z
          .string()
          .optional()
          .describe(
            'find (and add_tags/remove_tags instead of noteIds): Anki search query, e.g. \'deck:"Spanish" tag:verbs\', "is:new", "rated:2:1" (answered Again in the last 2 days), "prop:ivl>=21"'
          ),
        include: z
          .array(z.enum(INCLUDE_KEYS))
          .optional()
          .describe(
            'find: what each listed note carries (default ["fields"]; [] = IDs only). fields = field text (HTML stripped, truncated), tags, deck, model, state = per-card queue/interval/due/reps/lapses/ease, cards = card IDs'
          ),
        includeDetails: z
          .boolean()
          .optional()
          .describe('find: shorthand for include: all of fields, tags, deck, model, state, cards'),
        maxFieldChars: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            `find: truncate each field to this many characters (default ${DEFAULT_MAX_FIELD_CHARS}; 0 = no limit)`
          ),
        groupBy: z
          .enum(GROUP_BY_KEYS)
          .optional()
          .describe(
            'find: return counts per tag/deck/model ({notes, cards, new, seen}) or per scheduling state, over ALL matches, instead of a listing'
          ),
        format: z
          .enum(['lines', 'json'])
          .optional()
          .describe('find: "lines" (default, one line per note/group) or compact single-line JSON'),
        limit: z.number().int().min(1).optional().describe('find: max notes per page (default 50)'),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('find: notes to skip, for paging (default 0); use the returned next offset'),

        // get_info
        cardIds: z.array(z.number()).optional().describe('get_info: card IDs (max 50)'),
      }),
    },
    async (
      {
        operation,
        deckName,
        modelName,
        fields,
        tags,
        notes,
        filePath,
        dryRun,
        chunkSize,
        allowDuplicate,
        duplicateScope,
        noteId,
        noteIds,
        query,
        include,
        includeDetails,
        maxFieldChars,
        groupBy,
        format,
        limit,
        offset,
        cardIds,
      },
      ctx
    ) => {
      const dryRunOps = ['create_batch', 'add_tags', 'remove_tags'];
      const isWrite =
        !['find', 'get_info'].includes(operation) && !(dryRun && dryRunOps.includes(operation));
      try {
        assertDryRunSupported('manage_flashcards', operation, dryRun, dryRunOps);
        switch (operation) {
          case 'create': {
            if (!deckName || !modelName || !fields) {
              throw new InputError('create requires deckName, modelName, and fields');
            }
            const options: { allowDuplicate?: boolean; duplicateScope?: string } = {};
            if (allowDuplicate !== undefined) options.allowDuplicate = allowDuplicate;
            if (duplicateScope !== undefined) options.duplicateScope = duplicateScope;
            const note = {
              deckName,
              modelName,
              fields,
              tags: tags ?? [],
              ...(Object.keys(options).length > 0 ? { options } : {}),
            };
            const newNoteId = await ankiClient.note.addNote({ note });
            if (newNoteId === null) {
              throw new Error('Failed to add note - possibly duplicate or invalid fields');
            }
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Created flashcard with ID: ${newNoteId} in deck "${deckName}"`,
                },
              ],
            };
          }

          case 'create_batch': {
            if (notes && filePath) {
              throw new InputError('create_batch takes either notes or filePath, not both');
            }
            let inputNotes: NoteInput[];
            let source: string | undefined;
            if (filePath) {
              inputNotes = await readNotesFile(filePath);
              source = resolveFilePath(filePath);
            } else if (notes) {
              inputNotes = notes.map((n) => {
                const note: NoteInput = { fields: n.fields };
                if (n.deckName) note.deckName = n.deckName;
                if (n.modelName) note.modelName = n.modelName;
                if (n.tags) note.tags = n.tags;
                return note;
              });
            } else {
              throw new InputError('create_batch requires notes or filePath');
            }
            if (inputNotes.length === 0) {
              throw new InputError(`create_batch: no notes found${source ? ` in ${source}` : ''}`);
            }

            const resolved = resolveNotes(inputNotes, { deckName, modelName, tags });
            const progressToken = ctx.mcpReq._meta?.progressToken;
            const report = await runBatch(ankiClient, resolved, {
              chunkSize,
              dryRun,
              allowDuplicate,
              duplicateScope,
              onProgress:
                progressToken === undefined
                  ? undefined
                  : (done, total) =>
                      ctx.mcpReq
                        .notify({
                          method: 'notifications/progress',
                          params: {
                            progressToken,
                            progress: done,
                            total,
                            message: `Added ${done} of ${total} notes`,
                          },
                        })
                        .catch(() => {}),
            });
            return {
              content: [{ type: 'text', text: formatBatchReport(report, source) }],
              ...(report.abortedReason ? { isError: true } : {}),
            };
          }

          case 'update': {
            if (!noteId) {
              throw new InputError('update requires noteId');
            }
            if (!fields && !tags) {
              throw new InputError('update requires either fields or tags');
            }
            const updateData: Parameters<typeof ankiClient.note.updateNote>[0]['note'] = fields
              ? { id: noteId, fields, ...(tags ? { tags } : {}) }
              : { id: noteId, tags: tags ?? [] };
            await ankiClient.note.updateNote({ note: updateData });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Updated flashcard ${noteId}${fields ? ' (fields updated)' : ''}${tags ? ` (tags: ${tags.join(', ')})` : ''}`,
                },
              ],
            };
          }

          case 'delete': {
            if (!noteIds || noteIds.length === 0) {
              throw new InputError('delete requires noteIds array');
            }
            await ankiClient.note.deleteNotes({ notes: noteIds });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Deleted ${noteIds.length} flashcard(s): [${noteIds.join(', ')}]`,
                },
              ],
            };
          }

          case 'find': {
            if (!query) {
              throw new InputError(
                'find requires query (Anki search syntax, e.g. deck:"Spanish" or is:new)'
              );
            }
            const text = await runFind(ankiClient as unknown as FindClient, {
              query,
              include,
              includeDetails,
              maxFieldChars,
              groupBy,
              format,
              limit,
              offset,
            });
            return { content: [{ type: 'text', text }] };
          }

          case 'get_info': {
            if (!cardIds || cardIds.length === 0) {
              throw new InputError('get_info requires cardIds array');
            }

            // Warn if requesting too many cards at once
            if (cardIds.length > 50) {
              return {
                content: [
                  {
                    type: 'text',
                    text: `⚠️  Requesting ${cardIds.length} cards may use excessive context.\nRecommendation: Request fewer cards (≤50) or use 'find' with pagination instead.`,
                  },
                ],
              };
            }

            const cardsInfo = await ankiClient.card.cardsInfo({ cards: cardIds });
            return {
              content: [
                {
                  type: 'text',
                  text: `Card information (${cardsInfo.length} cards):\n${JSON.stringify(cardsInfo, null, 2)}`,
                },
              ],
            };
          }

          case 'add_tags':
          case 'remove_tags': {
            if (!tags || tags.length === 0) {
              throw new InputError(`${operation} requires tags plus noteIds or query`);
            }
            const adding = operation === 'add_tags';
            const tagText = tags.join(' ');
            const text = await runBulk({
              op: operation,
              kind: 'note',
              idsParam: 'noteIds',
              ids: noteIds,
              query,
              dryRun,
              find: (q) => ankiClient.note.findNotes({ query: q }),
              apply: (notes) =>
                adding
                  ? ankiClient.note.addTags({ notes, tags: tagText })
                  : ankiClient.note.removeTags({ notes, tags: tagText }),
              done: adding
                ? `Added tags [${tags.join(', ')}] to`
                : `Removed tags [${tags.join(', ')}] from`,
            });
            return { content: [{ type: 'text', text }] };
          }

          case 'clear_empty': {
            await ankiClient.note.removeEmptyNotes();
            return {
              content: [
                {
                  type: 'text',
                  text: '✓ Cleared all empty flashcards from collection',
                },
              ],
            };
          }

          default:
            throw new InputError(`Unknown operation: ${operation}`);
        }
      } catch (error) {
        throw await toolError('manage_flashcards', error, isWrite);
      }
    }
  );

  /**
   * TOOL 2: study_session
   * Interactive quiz and review operations
   * Covers: finding cards to study, answering cards, reviewing
   */
  server.registerTool(
    'study_session',
    {
      title: 'Study session and scheduling',
      description: DESCRIPTIONS.study_session,
      annotations: DESTRUCTIVE_WRITE,
      inputSchema: z.object({
        operation: z
          .enum([
            'find_due',
            'answer',
            'suspend',
            'unsuspend',
            'check_status',
            'forget',
            'relearn',
            'reposition',
          ])
          .describe('Which operation to run; see the tool description for required parameters'),

        query: z
          .string()
          .optional()
          .describe(
            'find_due (required), or suspend/unsuspend/forget/relearn/reposition instead of cardIds: Anki search query, e.g. \'deck:"Spanish"\' or "tag:verbs is:due". The server finds the cards, so thousands of cards work in one call'
          ),

        cardIds: z
          .array(z.number())
          .optional()
          .describe(
            'check_status (required), or suspend/unsuspend/forget/relearn/reposition instead of query: card IDs (not note IDs). For reposition, the order of this array is the new queue order'
          ),

        dryRun: z
          .boolean()
          .optional()
          .describe(
            "suspend/unsuspend/forget/relearn: report how many cards match (and sample IDs) without changing anything. reposition: list each card's planned position without writing. Rejected for other operations"
          ),

        start: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            'reposition: position of the first card. Default: the lowest position among new cards in the affected decks (the front of the queue)'
          ),
        step: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('reposition: gap between consecutive positions (default 1)'),
        shift: z
          .boolean()
          .optional()
          .describe(
            'reposition: push other new cards at or after start down so positions don\'t collide (like Anki\'s "Shift position of existing cards"). Default false: ties are broken by card ID'
          ),

        answers: z
          .array(
            z.object({
              cardId: z.number(),
              ease: z.number().min(1).max(4).describe('1=Again, 2=Hard, 3=Good, 4=Easy'),
            })
          )
          .optional()
          .describe('answer: one entry per reviewed card'),
      }),
    },
    async ({ operation, query, cardIds, answers, dryRun, start, step, shift }) => {
      const dryRunOps = ['suspend', 'unsuspend', 'forget', 'relearn', 'reposition'];
      const isWrite =
        !['find_due', 'check_status'].includes(operation) &&
        !(dryRun && dryRunOps.includes(operation));
      const bulk = (apply: (cards: number[]) => Promise<unknown>, done: string) =>
        runBulk({
          op: operation,
          kind: 'card',
          idsParam: 'cardIds',
          ids: cardIds,
          query,
          dryRun,
          find: (q) => ankiClient.card.findCards({ query: q }),
          apply,
          done,
        }).then((text) => ({ content: [{ type: 'text' as const, text }] }));
      try {
        assertDryRunSupported('study_session', operation, dryRun, dryRunOps);
        switch (operation) {
          case 'find_due': {
            if (!query) {
              throw new InputError('find_due requires query parameter');
            }
            const foundCardIds = await ankiClient.card.findCards({ query });

            if (foundCardIds.length > 0) {
              const dueStatus = await ankiClient.card.areDue({ cards: foundCardIds });
              const dueCards = foundCardIds.filter((_, idx) => dueStatus[idx]);
              return {
                content: [
                  {
                    type: 'text',
                    text: `Found ${foundCardIds.length} cards matching "${query}"\n${dueCards.length} are due for review now\nDue card IDs: [${dueCards.join(', ')}]`,
                  },
                ],
              };
            }

            return {
              content: [
                {
                  type: 'text',
                  text: `No cards found matching "${query}"`,
                },
              ],
            };
          }

          case 'answer': {
            if (!answers || answers.length === 0) {
              throw new InputError('answer requires answers array');
            }
            const results = await ankiClient.card.answerCards({ answers });
            const successCount = results.filter(Boolean).length;
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Answered ${successCount}/${answers.length} cards successfully`,
                },
              ],
            };
          }

          case 'suspend':
            return await bulk((cards) => ankiClient.card.suspend({ cards }), 'Suspended');

          case 'unsuspend':
            return await bulk((cards) => ankiClient.card.unsuspend({ cards }), 'Unsuspended');

          case 'check_status': {
            if (!cardIds || cardIds.length === 0) {
              throw new InputError('check_status requires cardIds');
            }
            const [dueStatus, suspendedStatus] = await Promise.all([
              ankiClient.card.areDue({ cards: cardIds }),
              ankiClient.card.areSuspended({ cards: cardIds }),
            ]);

            const statusInfo = cardIds.map((id, idx) => ({
              cardId: id,
              isDue: dueStatus[idx],
              isSuspended: suspendedStatus[idx],
            }));

            return {
              content: [
                {
                  type: 'text',
                  text: `Card status:\n${JSON.stringify(statusInfo, null, 2)}`,
                },
              ],
            };
          }

          case 'forget':
            return await bulk(
              (cards) => ankiClient.card.forgetCards({ cards }),
              'Reset to new (review progress discarded):'
            );

          case 'relearn':
            return await bulk(
              (cards) => ankiClient.card.relearnCards({ cards }),
              'Set to relearn:'
            );

          case 'reposition': {
            const text = await repositionNewCards(ankiClient as unknown as RepositionClient, {
              cardIds,
              query,
              start,
              step,
              shift,
              dryRun,
            });
            return { content: [{ type: 'text', text }] };
          }

          default:
            throw new InputError(`Unknown operation: ${operation}`);
        }
      } catch (error) {
        throw await toolError('study_session', error, isWrite);
      }
    }
  );

  /**
   * TOOL 3: manage_decks
   * Deck creation, configuration, and organization
   */
  server.registerTool(
    'manage_decks',
    {
      title: 'Manage decks',
      description: DESCRIPTIONS.manage_decks,
      annotations: DESTRUCTIVE_WRITE,
      inputSchema: z.object({
        operation: z
          .enum([
            'create',
            'rename',
            'delete',
            'list',
            'get_stats',
            'move_cards',
            'get_config',
            'set_config',
            'set_limits',
            'set_display_order',
          ])
          .describe('Which operation to run; see the tool description for required parameters'),

        deckName: z
          .string()
          .optional()
          .describe(
            'create/rename/set_limits/set_display_order/get_stats/get_config: deck name; use "Parent::Child" for subdecks'
          ),
        newName: z.string().optional().describe('rename: the new deck name (subdecks follow)'),
        deckNames: z
          .array(z.string())
          .optional()
          .describe('delete/set_config: deck names to act on. get_stats: several decks at once'),
        deleteCards: z
          .boolean()
          .optional()
          .describe(
            'delete: must be true or omitted; AnkiConnect always deletes a deck together with its cards'
          ),
        requireEmpty: z
          .boolean()
          .optional()
          .describe('delete: refuse (and delete nothing) if any of the decks has cards'),

        newPerDay: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('create/set_limits: max new cards per day for this deck only'),
        reviewsPerDay: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('create/set_limits: max reviews per day for this deck only'),

        cardIds: z
          .array(z.number())
          .optional()
          .describe('move_cards: card IDs to move (or use query)'),
        query: z
          .string()
          .optional()
          .describe(
            'move_cards: Anki search query selecting the cards to move instead of cardIds, e.g. \'deck:"Old" tag:verbs\''
          ),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            'move_cards only: report how many cards match, from which decks, without moving them. Rejected for other operations'
          ),
        targetDeck: z
          .string()
          .optional()
          .describe('move_cards: destination deck (created if missing)'),

        configId: z
          .number()
          .optional()
          .describe('set_config: ID of an existing options preset (see get_config)'),

        raw: z
          .boolean()
          .optional()
          .describe('get_config: true returns the full preset JSON instead of the summary'),
        newGatherOrder: z
          .enum(NEW_GATHER_ORDER_NAMES)
          .optional()
          .describe('set_display_order: which new cards are gathered for today'),
        newSortOrder: z
          .enum(NEW_SORT_ORDER_NAMES)
          .optional()
          .describe('set_display_order: how gathered new cards are ordered'),
        reviewOrder: z
          .enum(REVIEW_ORDER_NAMES)
          .optional()
          .describe('set_display_order: order of review cards'),
        newReviewMix: z
          .enum(REVIEW_MIX_NAMES)
          .optional()
          .describe('set_display_order: when new cards show relative to reviews'),
        interdayLearningMix: z
          .enum(REVIEW_MIX_NAMES)
          .optional()
          .describe('set_display_order: when interday learning cards show relative to reviews'),
      }),
    },
    async ({
      operation,
      deckName,
      deckNames,
      deleteCards,
      newPerDay,
      reviewsPerDay,
      cardIds,
      targetDeck,
      configId,
      newName,
      requireEmpty,
      query,
      dryRun,
      raw,
      ...displayOrder
    }) => {
      const isWrite =
        !['list', 'get_stats', 'get_config'].includes(operation) &&
        !(dryRun && operation === 'move_cards');
      try {
        assertDryRunSupported('manage_decks', operation, dryRun, ['move_cards']);
        switch (operation) {
          case 'create': {
            if (!deckName) {
              throw new InputError('create requires deckName');
            }
            const result = await ankiClient.deck.createDeck({ deck: deckName });
            let text = `✓ Created deck "${deckName}" (ID: ${String(result)})`;
            if (newPerDay !== undefined || reviewsPerDay !== undefined) {
              try {
                const limits = await setDeckLimits(ankiClient, deckName, {
                  newPerDay,
                  reviewsPerDay,
                });
                text += `\n${formatDeckLimits(deckName, limits)}`;
              } catch (limitsError) {
                const reason = await explainWriteFailure(ankiClient, limitsError);
                return {
                  content: [
                    {
                      type: 'text',
                      text: `${text}, but its limits were not set: ${reason}\nRetry with manage_decks set_limits.`,
                    },
                  ],
                  isError: true,
                };
              }
            }
            return { content: [{ type: 'text', text }] };
          }

          case 'set_limits': {
            if (!deckName) {
              throw new InputError('set_limits requires deckName');
            }
            if (newPerDay === undefined && reviewsPerDay === undefined) {
              throw new InputError('set_limits requires newPerDay and/or reviewsPerDay');
            }
            const limits = await setDeckLimits(ankiClient, deckName, { newPerDay, reviewsPerDay });
            return { content: [{ type: 'text', text: formatDeckLimits(deckName, limits) }] };
          }

          case 'delete': {
            if (!deckNames || deckNames.length === 0) {
              throw new InputError('delete requires deckNames');
            }
            if (deleteCards === false) {
              throw new InputError(
                'AnkiConnect can only delete a deck together with its cards. Move the cards elsewhere first with move_cards, then delete.'
              );
            }
            const text = await deleteDecksReport(ankiClient, deckNames, requireEmpty);
            return { content: [{ type: 'text', text }] };
          }

          case 'rename': {
            if (!deckName || !newName) {
              throw new InputError('rename requires deckName and newName');
            }
            const text = await renameDeck(ankiClient, deckName, newName);
            return { content: [{ type: 'text', text }] };
          }

          case 'list': {
            const decks = await ankiClient.deck.deckNamesAndIds();
            const deckList = Object.entries(decks)
              .map(([name, id]) => `  • ${name} (ID: ${id})`)
              .join('\n');
            return {
              content: [
                {
                  type: 'text',
                  text: `Decks (${Object.keys(decks).length}):\n${deckList}`,
                },
              ],
            };
          }

          case 'get_stats': {
            const text = await getDeckStatsText(ankiClient, deckName, deckNames);
            return { content: [{ type: 'text', text }] };
          }

          case 'move_cards': {
            if (!targetDeck) {
              throw new InputError('move_cards requires targetDeck plus cardIds or query');
            }
            const text = await runBulk({
              op: 'move_cards',
              kind: 'card',
              idsParam: 'cardIds',
              ids: cardIds,
              query,
              dryRun,
              find: (q) => ankiClient.card.findCards({ query: q }),
              apply: (cards) => ankiClient.deck.changeDeck({ cards, deck: targetDeck }),
              done: 'Moved',
              suffix: ` to ${JSON.stringify(targetDeck)}`,
              describe: (ids) => cardsByDeck(ankiClient, ids),
            });
            return { content: [{ type: 'text', text }] };
          }

          case 'get_config': {
            if (!deckName) {
              throw new InputError('get_config requires deckName');
            }
            const text = await getConfigText(ankiClient, deckName, raw);
            return { content: [{ type: 'text', text }] };
          }

          case 'set_display_order': {
            if (!deckName) {
              throw new InputError('set_display_order requires deckName');
            }
            const result = await setDisplayOrder(ankiClient, deckName, displayOrder);
            return { content: [{ type: 'text', text: formatDisplayOrder(deckName, result) }] };
          }

          case 'set_config': {
            if (!deckNames || !configId) {
              throw new InputError('set_config requires deckNames and configId');
            }
            await ankiClient.deck.setDeckConfigId({ configId, decks: deckNames });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Applied config ${configId} to: ${deckNames.join(', ')}`,
                },
              ],
            };
          }

          default:
            throw new InputError(`Unknown operation: ${operation}`);
        }
      } catch (error) {
        throw await toolError('manage_decks', error, isWrite);
      }
    }
  );

  /**
   * TOOL 4: get_analytics
   * Statistics and learning insights
   */
  server.registerTool(
    'get_analytics',
    {
      title: 'Study analytics',
      description: DESCRIPTIONS.get_analytics,
      annotations: READ_ONLY,
      inputSchema: z.object({
        scope: z
          .enum([
            'deck_overview',
            'collection_stats',
            'reviews_by_day',
            'trouble_cards',
            'deck_stats',
            'reviews_today',
            'card_reviews',
            'card_details',
          ])
          .describe('Which statistics to read; see the tool description for required parameters'),

        deckName: z
          .string()
          .optional()
          .describe(
            'Deck (includes subdecks). Required for deck_overview, deck_stats, card_reviews; optional filter for collection_stats, reviews_by_day, trouble_cards (omit = whole collection)'
          ),
        days: z
          .number()
          .int()
          .min(1)
          .max(3660)
          .optional()
          .describe(
            'collection_stats: forecast length (default 14, max 90); reviews_by_day: days back incl. today (default 30); deck_overview: stats window (default 30); trouble_cards: window (default 7)'
          ),
        since: z
          .string()
          .optional()
          .describe('reviews_by_day: start date YYYY-MM-DD (overrides days)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .optional()
          .describe(
            'trouble_cards: worst cards listed (default 10); deck_overview: top tags (default 10); card_reviews: max rows before summarizing (default 300)'
          ),
        cardIds: z.array(z.number()).optional().describe('card_details: card IDs'),
        startTimestamp: z
          .number()
          .optional()
          .describe(
            'card_reviews: only reviews after this review ID (epoch milliseconds), e.g. Date.now() - 7 days'
          ),
        wholeCollection: z
          .boolean()
          .optional()
          .describe('Deprecated and ignored; collection_stats uses deckName (omit for all decks)'),
      }),
    },
    async ({ scope, deckName, cardIds, startTimestamp, days, since, limit }) => {
      const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
      try {
        switch (scope) {
          case 'deck_overview':
            return text(await deckOverview(ankiClient, { deckName, days, limit }));

          case 'collection_stats':
            if (days !== undefined && days > 90) {
              throw new InputError('collection_stats forecasts at most 90 days');
            }
            return text(await collectionStats(ankiClient, { deckName, days }));

          case 'reviews_by_day':
            return text(await reviewsByDay(ankiClient, { deckName, days, since }));

          case 'trouble_cards':
            return text(await troubleCards(ankiClient, { deckName, days, limit }));

          case 'card_reviews':
            return text(await cardReviews(ankiClient, { deckName, startTimestamp, limit }));

          case 'deck_stats': {
            if (!deckName) {
              throw new InputError('deck_stats requires deckName');
            }
            // getDeckStats creates unknown decks, so validate the name first.
            assertDeckExists(await ankiClient.deck.deckNames(), deckName);
            const stats = await ankiClient.deck.getDeckStats({ decks: [deckName] });
            return text(`Statistics for "${deckName}": ${JSON.stringify(stats)}`);
          }

          case 'reviews_today': {
            const count = await ankiClient.statistic.getNumCardsReviewedToday();
            return text(`Reviews today (all decks): ${count}`);
          }

          case 'card_details': {
            if (!cardIds || cardIds.length === 0) {
              throw new InputError('card_details requires cardIds');
            }
            const [easeFactors, intervals] = await Promise.all([
              ankiClient.card.getEaseFactors({ cards: cardIds }),
              ankiClient.card.getIntervals({ cards: cardIds, complete: false }),
            ]);
            const details = cardIds.map((id, idx) => ({
              cardId: id,
              easeFactor: easeFactors[idx],
              currentInterval: intervals[idx],
            }));
            return text(JSON.stringify(details));
          }

          default:
            throw new InputError(`Unknown scope: ${scope}`);
        }
      } catch (error) {
        throw await toolError('get_analytics', error, false);
      }
    }
  );

  /**
   * TOOL 5: manage_models
   * Note type (model) configuration
   */
  server.registerTool(
    'manage_models',
    {
      title: 'Manage note types',
      description: DESCRIPTIONS.manage_models,
      annotations: DESTRUCTIVE_WRITE,
      inputSchema: z.object({
        operation: z
          .enum([
            'list',
            'create',
            'add_field',
            'remove_field',
            'rename_field',
            'add_template',
            'remove_template',
            'update_styling',
          ])
          .describe('Which operation to run; see the tool description for required parameters'),

        modelName: z
          .string()
          .optional()
          .describe('Note type name (all operations except list), e.g. "Basic"'),

        // For create
        fields: z.array(z.string()).optional().describe('create: field names in order'),
        templates: z
          .array(
            z.object({
              Front: z.string(),
              Back: z.string(),
            })
          )
          .optional()
          .describe(
            'create: card templates, e.g. [{ Front: "{{Front}}", Back: "{{FrontSide}}<hr id=answer>{{Back}}" }]'
          ),
        css: z.string().optional().describe('create/update_styling: CSS for the card templates'),
        isCloze: z.boolean().optional().describe('create: make a cloze deletion note type'),

        // For field operations
        fieldName: z
          .string()
          .optional()
          .describe('add_field/remove_field/rename_field: field name (current name for rename)'),
        newFieldName: z.string().optional().describe('rename_field: new field name'),
        fieldIndex: z.number().optional().describe('add_field: 0-based position for the new field'),

        // For template operations
        templateName: z
          .string()
          .optional()
          .describe('remove_template: template name, e.g. "Card 1"'),
        template: z
          .object({
            Front: z.string(),
            Back: z.string(),
          })
          .optional()
          .describe('add_template: template to add, { Front, Back } HTML'),
      }),
    },
    async ({
      operation,
      modelName,
      fields,
      templates,
      css,
      isCloze,
      fieldName,
      newFieldName,
      fieldIndex,
      templateName,
      template,
    }) => {
      const isWrite = operation !== 'list';
      try {
        switch (operation) {
          case 'list': {
            const models = await ankiClient.model.modelNamesAndIds();
            const details = await ankiClient.model.findModelsById({
              modelIds: Object.values(models),
            });
            const modelList = details
              .map((model) => {
                const fieldNames = [...model.flds]
                  .sort((a, b) => a.ord - b.ord)
                  .map((f) => f.name)
                  .join(', ');
                const cloze = model.type === 1 ? ', cloze' : '';
                return `  • ${model.name} (ID: ${model.id}${cloze}) fields: ${fieldNames}`;
              })
              .join('\n');
            return {
              content: [
                {
                  type: 'text',
                  text: `Note Types (${details.length}):\n${modelList}`,
                },
              ],
            };
          }

          case 'create': {
            if (!modelName || !fields || !templates) {
              throw new InputError('create requires modelName, fields, and templates');
            }
            const modelParams: Parameters<typeof ankiClient.model.createModel>[0] = {
              modelName,
              inOrderFields: fields,
              cardTemplates: templates,
            };
            if (css) modelParams.css = css;
            if (isCloze !== undefined) modelParams.isCloze = isCloze;

            const result = await ankiClient.model.createModel(modelParams);
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Created note type "${modelName}" (ID: ${result.id})`,
                },
              ],
            };
          }

          case 'add_field': {
            if (!modelName || !fieldName || fieldIndex === undefined) {
              throw new InputError('add_field requires modelName, fieldName, and fieldIndex');
            }
            await ankiClient.model.modelFieldAdd({ modelName, fieldName, index: fieldIndex });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Added field "${fieldName}" to "${modelName}" at position ${fieldIndex}`,
                },
              ],
            };
          }

          case 'remove_field': {
            if (!modelName || !fieldName) {
              throw new InputError('remove_field requires modelName and fieldName');
            }
            await ankiClient.model.modelFieldRemove({ modelName, fieldName });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Removed field "${fieldName}" from "${modelName}"`,
                },
              ],
            };
          }

          case 'rename_field': {
            if (!modelName || !fieldName || !newFieldName) {
              throw new InputError('rename_field requires modelName, fieldName, and newFieldName');
            }
            await ankiClient.model.modelFieldRename({
              modelName,
              oldFieldName: fieldName,
              newFieldName,
            });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Renamed field "${fieldName}" to "${newFieldName}" in "${modelName}"`,
                },
              ],
            };
          }

          case 'add_template': {
            if (!modelName || !template) {
              throw new InputError('add_template requires modelName and template');
            }
            await ankiClient.model.modelTemplateAdd({ modelName, template });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Added template to "${modelName}"`,
                },
              ],
            };
          }

          case 'remove_template': {
            if (!modelName || !templateName) {
              throw new InputError('remove_template requires modelName and templateName');
            }
            await ankiClient.model.modelTemplateRemove({ modelName, templateName });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Removed template "${templateName}" from "${modelName}"`,
                },
              ],
            };
          }

          case 'update_styling': {
            if (!modelName || !css) {
              throw new InputError('update_styling requires modelName and css');
            }
            await ankiClient.model.updateModelStyling({ model: { name: modelName, css } });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Updated styling for "${modelName}"`,
                },
              ],
            };
          }

          default:
            throw new InputError(`Unknown operation: ${operation}`);
        }
      } catch (error) {
        throw await toolError('manage_models', error, isWrite);
      }
    }
  );

  /**
   * TOOL 6: anki_operations
   * Utility operations: sync, media, export/import, version
   */
  server.registerTool(
    'anki_operations',
    {
      title: 'Anki utilities: sync, packages, media',
      description: DESCRIPTIONS.anki_operations,
      annotations: DESTRUCTIVE_WRITE_OPEN_WORLD,
      inputSchema: z.object({
        operation: z
          .enum([
            'sync',
            'version',
            'export_deck',
            'import_package',
            'store_media',
            'retrieve_media',
            'delete_media',
            'list_media',
            'get_profiles',
          ])
          .describe('Which operation to run; see the tool description for required parameters'),

        // Export/import
        deckName: z.string().optional().describe('export_deck: deck to export'),
        filePath: z
          .string()
          .optional()
          .describe('export_deck: .apkg path to write. import_package: .apkg path to read'),
        includeSched: z
          .boolean()
          .optional()
          .describe('export_deck: include review history and scheduling (default false)'),

        // Media
        filename: z
          .string()
          .optional()
          .describe('store_media/retrieve_media/delete_media: media file name, e.g. "cat.png"'),
        mediaData: z
          .string()
          .optional()
          .describe('store_media: base64 file contents (or use mediaUrl)'),
        mediaUrl: z
          .string()
          .optional()
          .describe('store_media: URL Anki downloads the file from (or use mediaData)'),
        pattern: z.string().optional().describe('list_media: glob pattern, e.g. "*.png" or "*"'),
      }),
    },
    async ({
      operation,
      deckName,
      filePath,
      includeSched,
      filename,
      mediaData,
      mediaUrl,
      pattern,
    }) => {
      const isWrite = !['version', 'retrieve_media', 'list_media', 'get_profiles'].includes(
        operation
      );
      try {
        switch (operation) {
          case 'sync': {
            await ankiClient.miscellaneous.sync();
            return {
              content: [
                {
                  type: 'text',
                  text: '✓ Sync initiated successfully',
                },
              ],
            };
          }

          case 'version': {
            const version = await ankiClient.miscellaneous.version();
            return {
              content: [
                {
                  type: 'text',
                  text: `AnkiConnect version: ${version}`,
                },
              ],
            };
          }

          case 'export_deck': {
            if (!deckName || !filePath) {
              throw new InputError('export_deck requires deckName and filePath');
            }
            const params: Parameters<typeof ankiClient.miscellaneous.exportPackage>[0] = {
              deck: deckName,
              path: filePath,
            };
            if (includeSched !== undefined) params.includeSched = includeSched;
            await ankiClient.miscellaneous.exportPackage(params);
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Exported deck "${deckName}" to ${filePath}`,
                },
              ],
            };
          }

          case 'import_package': {
            if (!filePath) {
              throw new InputError('import_package requires filePath');
            }
            await ankiClient.miscellaneous.importPackage({ path: filePath });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Imported package from ${filePath}`,
                },
              ],
            };
          }

          case 'store_media': {
            if (!filename) {
              throw new InputError('store_media requires filename');
            }
            if (!mediaData && !mediaUrl) {
              throw new InputError('store_media requires either mediaData or mediaUrl');
            }
            const params: Parameters<typeof ankiClient.media.storeMediaFile>[0] = { filename };
            if (mediaData) params.data = mediaData;
            if (mediaUrl) params.url = mediaUrl;

            const storedName = await ankiClient.media.storeMediaFile(params);
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Stored media file as: ${storedName}`,
                },
              ],
            };
          }

          case 'retrieve_media': {
            if (!filename) {
              throw new InputError('retrieve_media requires filename');
            }
            const content = await ankiClient.media.retrieveMediaFile({ filename });
            if (content === false) {
              return {
                content: [
                  {
                    type: 'text',
                    text: `Media file "${filename}" not found`,
                  },
                ],
              };
            }
            return {
              content: [
                {
                  type: 'text',
                  text: `Retrieved "${filename}" (${content.length} chars)`,
                },
              ],
            };
          }

          case 'delete_media': {
            if (!filename) {
              throw new InputError('delete_media requires filename');
            }
            await ankiClient.media.deleteMediaFile({ filename });
            return {
              content: [
                {
                  type: 'text',
                  text: `✓ Deleted media file: ${filename}`,
                },
              ],
            };
          }

          case 'list_media': {
            if (!pattern) {
              throw new InputError('list_media requires pattern (e.g., "*.jpg", "*")');
            }
            const files = await ankiClient.media.getMediaFilesNames({ pattern });
            return {
              content: [
                {
                  type: 'text',
                  text: `Media files matching "${pattern}" (${files.length}):\n${JSON.stringify(files, null, 2)}`,
                },
              ],
            };
          }

          case 'get_profiles': {
            const profiles = await ankiClient.miscellaneous.getProfiles();
            return {
              content: [
                {
                  type: 'text',
                  text: `Available profiles:\n${JSON.stringify(profiles, null, 2)}`,
                },
              ],
            };
          }

          default:
            throw new InputError(`Unknown operation: ${operation}`);
        }
      } catch (error) {
        throw await toolError('anki_operations', error, isWrite);
      }
    }
  );

  /**
   * TOOL 7: get_media_file
   * Retrieve media files from Anki collection as base64-encoded data
   * This enables AI assistants to view and work with images/audio referenced in cards
   */
  server.registerTool(
    'get_media_file',
    {
      title: 'Get media file contents',
      description: DESCRIPTIONS.get_media_file,
      annotations: READ_ONLY,
      inputSchema: z.object({
        filename: z
          .string()
          .describe('Bare media file name as referenced in a card, e.g. "image.png" (no paths)'),
      }),
    },
    async ({ filename }) => {
      try {
        // Validate filename (basic security check)
        if (
          !filename ||
          filename.includes('..') ||
          filename.includes('/') ||
          filename.includes('\\')
        ) {
          throw new InputError(
            'Invalid filename: must be a simple filename without path traversal'
          );
        }

        // Retrieve the media file from AnkiConnect
        const base64Content = await ankiClient.media.retrieveMediaFile({ filename });

        if (base64Content === false) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: `File not found: ${filename}`,
                  filename,
                }),
              },
            ],
          };
        }

        // Detect MIME type from file extension
        const extension = filename.split('.').pop()?.toLowerCase() ?? '';
        const mimeType = MIME_TYPES[extension] ?? 'application/octet-stream';

        // Calculate size (approximate from base64 length)
        const size = Math.floor((base64Content.length * 3) / 4);

        // Return the file data with metadata
        const response = {
          filename,
          mimeType,
          base64Data: base64Content,
          size,
        };

        // For images, return as image content that Claude can analyze
        // Note: Claude can see the image but it won't display to the user
        if (mimeType.startsWith('image/')) {
          return {
            content: [
              {
                type: 'image',
                data: base64Content,
                mimeType,
              },
              {
                type: 'text',
                text: `📷 Image: ${filename}
Format: ${mimeType}
Size: ${(size / 1024).toFixed(1)} KB

Note: I can see and analyze this image, but it won't display in the UI. I can describe what I see or answer questions about it.`,
              },
            ],
          };
        }

        // For non-images, return as text with metadata
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(response, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: `Failed to retrieve media file: ${error instanceof Error ? error.message : String(error)}`,
                filename,
              }),
            },
          ],
        };
      }
    }
  );
}
