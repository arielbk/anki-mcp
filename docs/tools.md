# Tool reference

Full reference for the tools, resources and prompt that anki-mcp exposes. The [README](../README.md) has the short version.

Every tool except `get_media_file` takes an `operation` (or, for `get_analytics`, a `scope`), so eight tools cover the whole AnkiConnect API.

> **Upgrading from 1.x:** three tools were renamed: `study_session` → `manage_scheduling`, `anki_operations` → `manage_collection`, `anki_gui` → `control_gui`. The `get_analytics` scope `deck_stats` was removed; use `manage_decks` `get_stats`.
>
> **Upgrading from 0.5.x:** the separate `gui_*` tools were merged into `control_gui`. `gui_browse` is now `control_gui` with `operation: "browse"`, and so on.

## Command line

Every tool also runs as a one-shot command, without an MCP client. This is how the [skills](../skills/) call Anki when the MCP server isn't set up:

```bash
npx -y @arielbk/anki-mcp@latest call <tool> '<json arguments>'
npx -y @arielbk/anki-mcp@latest call <tool> - <<'EOF'   # read the arguments from stdin
{"operation":"find","query":"deck:\"Spanish\" tag:verbs"}
EOF
npx -y @arielbk/anki-mcp@latest tools          # list the tools
npx -y @arielbk/anki-mcp@latest tools <tool>   # a tool's description and JSON input schema
```

The arguments are the same JSON an MCP client would send, and the command runs the same server code in-process, so validation and results are identical. The result's text goes to stdout. A failed call (validation error, AnkiConnect unreachable, a tool error) prints its message to stderr and exits with 1; a usage error exits with 2. Images and audio from `get_media_file` are summarised rather than printed.

## Manage Flashcards (`manage_flashcards`)

Create, update, delete, and search your flashcards. Perfect for content creation, bulk updates, and organization.

### Batch creation (`create_batch`)

- **Defaults:** top-level `deckName`, `modelName` and `tags` apply to every note. A note's own `deckName`/`modelName` override the defaults; its `tags` are added to the default tags.
- **Chunking:** notes are sent one chunk at a time (`chunkSize`, default 10, max 50) with a short pause between chunks, so large imports don't overload Anki.
- **Per-note results:** every note is reported as `#n "first 40 chars of the first field"` with its new note ID or the reason it failed (duplicate in the collection or earlier in the same batch, unknown note type, wrong field names, empty first field, ...). Field names match case-insensitively (`front` works for `Front`).
- **Partial failure:** if Anki stops responding partway, the batch stops and reports which notes were saved, which chunk may or may not have been saved, and which notes to resend.
- **Duplicates:** `allowDuplicate: true` allows notes whose first field already exists; `duplicateScope: "deck"` checks for duplicates only in the target deck (default: whole collection).
- **Dry run:** `dryRun: true` validates every note (note type, field names, duplicates) without writing anything.

### Import from a file

Instead of `notes`, pass `filePath` (an absolute path or `~/...`; relative paths are rejected because the server's working directory is usually not your project) to a `.json`, `.csv` or `.tsv` file. An agent can draft cards to a file for you to review, then import them in one call without sending every card through the conversation.

- **JSON:** an array of notes, same shape as `notes`: `[{ "fields": { "Front": "...", "Back": "..." }, "tags": ["x"] }]`
- **CSV / TSV:** the header row holds the field names. Optional `tags` (space-separated), `deck` and `model` columns set those per row. Quoted fields may contain commas, tabs, newlines and `""` for a literal quote. Anki text-export header lines (`#separator:`, `#html:`, `#columns:`, `#deck:`, `#notetype:`, `#tags:`) are understood; `#columns:` replaces the header row.

```csv
Front,Back,tags
"What does <code>Array.prototype.map</code> return?",A new array,js arrays
Capital of France,Paris,geography
```

```json
{
  "operation": "create_batch",
  "filePath": "/Users/me/cards.csv",
  "deckName": "Interview prep",
  "modelName": "Basic",
  "dryRun": true
}
```

### Searching (`find`)

`find` takes any Anki search query and returns compact results: the total match count, the next offset, and one line per note. Use `include` to choose what each note carries (`fields`, `tags`, `deck`, `model`, `cards`, `state`). The default is `["fields"]`, with HTML stripped and each field cut to `maxFieldChars` (default 120). `state` adds each card's queue (new, learning, review, relearning, suspended or buried), interval, due date, reps, lapses and ease. `includeDetails: true` still works and means all of these.

```json
{ "operation": "find", "query": "rated:2:1", "include": ["tags", "state"] }
```

For counts, use `groupBy` (`tag`, `deck`, `model` or `state`). It covers every match, not just one page:

```json
{ "operation": "find", "query": "deck:\"Interview prep\"", "groupBy": "tag" }
```

```
166 notes, 166 cards (126 new, 40 seen) match "deck:\"Interview prep\""; 27 tag groups
infra: 96 notes, 96 cards, 56 new, 40 seen
postgres: 44 notes, 44 cards, 4 new, 40 seen
...
```

Listings are capped at about 20k characters. Past that you get the notes that fit, the total, and a hint to narrow the query. `format: "json"` returns single-line JSON instead. Handy queries: `rated:2:1` (answered Again in the last 2 days), `is:new`, `is:due`, `prop:ivl>=21` (mature), `prop:lapses>=3`, `deck:"Name"`, `tag:name`.

## Manage Scheduling (`manage_scheduling`)

Run quizzes and change review state: `find_due` returns the IDs of cards due now, `answer` records reviews, and `suspend`, `unsuspend`, `forget` and `relearn` change scheduling, and `reposition` orders new cards. For due counts use `manage_decks` `get_stats`; for progress over time, `get_analytics`.

`suspend`, `unsuspend`, `forget` and `relearn` take `cardIds` or a `query` (Anki search syntax). With a query, the server finds the cards itself, so pausing a whole deck is one call however many cards it has. `dryRun: true` returns the match count without changing anything:

```json
{ "operation": "suspend", "query": "deck:\"Hrvatski\"", "dryRun": true }
```

The same `query` / `dryRun` options work for `manage_decks` `move_cards` (which also reports the source decks) and `manage_flashcards` `add_tags` / `remove_tags`. Other operations reject `dryRun` rather than ignore it.

`reposition` sets the order new cards are introduced. Pass `cardIds` in the order you want (for example, interleaved topics, or one topic first ahead of an exam), or a `query` to keep their current order. Card _i_ gets position `start + i × step`. `start` defaults to the front of the deck's new queue and `step` to 1. `shift: true` pushes other new cards down to make room, like Anki's "Shift position of existing cards". Cards that aren't new are skipped and listed, and their scheduling isn't touched. `dryRun: true` lists each card's planned position. Positions only take effect when the deck's new card gather order is `deck` or `ascending_position` (see `manage_decks` `set_display_order`), and the reply warns you if it isn't:

```json
{
  "operation": "reposition",
  "cardIds": [1700000000003, 1700000000001, 1700000000002],
  "dryRun": true
}
```

## Manage Decks (`manage_decks`)

Create and organize decks, move cards around, and configure deck settings.

`rename` takes `deckName` and `newName`. AnkiConnect has no rename, so the server creates the new deck (and subdecks), gives each the old deck's options preset, moves the cards (scheduling is kept) and deletes the old decks once they are empty. It refuses to merge into an existing deck that has cards. Anki's "studied today" counters start fresh for the new deck.

`delete` reports how many cards each deck held (a filtered deck's cards go back to their home decks, and are reported that way). Pass `requireEmpty: true` to refuse if any of the decks still has cards that would be deleted.

`get_stats` answers "what's due today?": it takes `deckName` or `deckNames` (an array) and returns one line per deck with the total card count and today's new, learning and review due counts. Unknown deck names are reported, not created.

### Per-deck daily limits

Decks usually share an options preset (e.g. "Default"), so changing it changes every deck that uses it. To give one deck its own limits, use `create` with `newPerDay` / `reviewsPerDay`, or `set_limits` on an existing deck:

```json
{ "operation": "set_limits", "deckName": "Interview prep", "newPerDay": 15 }
```

If the deck uses a shared preset, it is cloned into a new preset named after the deck, assigned to that deck only, and then changed. Other decks are not affected.

### Options and display order

`get_config` returns a readable summary of the deck's preset: which other decks share it, daily limits, learning/relearning steps, leech handling, sibling burying, maximum interval, FSRS desired retention, and the display order with named values. Pass `raw: true` for the full preset JSON (FSRS parameters included).

`set_display_order` changes the order cards are shown in, with the same shared-preset safety as `set_limits` (it reports each change as old → new and whether a preset was cloned). Give `deckName` plus any of:

| Parameter             | Values                                                                                                                                                                                                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `newGatherOrder`      | `deck`, `deck_then_random_notes`, `ascending_position`, `descending_position`, `random_notes`, `random_cards`                                                                                                                                                                           |
| `newSortOrder`        | `card_type_then_gathered`, `gathered`, `card_type_then_random`, `random_note_then_card_type`, `random`                                                                                                                                                                                  |
| `reviewOrder`         | `due_date_then_random`, `due_date_then_deck`, `deck_then_due_date`, `ascending_intervals`, `descending_intervals`, `ascending_ease`, `descending_ease`, `ascending_retrievability`, `descending_retrievability`, `relative_overdueness`, `random`, `order_added`, `reverse_order_added` |
| `newReviewMix`        | `mix_with_reviews`, `after_reviews`, `before_reviews`                                                                                                                                                                                                                                   |
| `interdayLearningMix` | `mix_with_reviews`, `after_reviews`, `before_reviews`                                                                                                                                                                                                                                   |

```json
{ "operation": "set_display_order", "deckName": "Interview prep", "newGatherOrder": "random_notes" }
```

Anki uses the display order of the deck you click to study, not its subdecks'.

## Get Analytics (`get_analytics`)

Progress and review history ("how am I doing?", "what am I failing?"), aggregated by the server into compact JSON or one line per row (never Anki's HTML stats page). For today's due counts per deck, use `manage_decks` `get_stats`. `deckName` includes subdecks; where it is optional, omitting it covers the whole collection.

| Scope              | Parameters                                       | Returns                                                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deck_overview`    | `deckName`, `days` (30), `limit` (10)            | Counts (new/learning/review/suspended, seen vs unseen), the preset's new/day and reviews/day limits, the date the unseen cards run out at the new/day limit, reviews, correct % and retention over the window, top tags by Again count |
| `collection_stats` | `deckName?`, `days` (forecast, 14)               | Studied today, card counts (new/learning/young/mature/suspended), correct % by card type over 30 days, due forecast (overdue split out), what Anki shows today per deck after limits, average/longest interval                         |
| `reviews_by_day`   | `deckName?`, `days` (30) or `since` (YYYY-MM-DD) | `2026-11-28: 91` lines including zero days, plus a total                                                                                                                                                                               |
| `trouble_cards`    | `deckName?`, `days` (7), `limit` (10)            | Cards answered Again in the window grouped by tag, and the worst cards (front text, again count, lapses)                                                                                                                               |
| `reviews_today`    | –                                                | Reviews today                                                                                                                                                                                                                          |
| `card_reviews`     | `deckName`, `startTimestamp`, `limit` (300)      | Raw review log, one line per review; a summary with narrowing hints when over `limit`                                                                                                                                                  |
| `card_details`     | `cardIds`                                        | Ease factor and interval per card                                                                                                                                                                                                      |

```json
{ "scope": "deck_overview", "deckName": "Interview prep" }
```

For the failing cards themselves, use `manage_flashcards` `find` with Anki search syntax, e.g. `rated:2:1` (answered Again in the last two days).

## Manage Models (`manage_models`)

Customize note types, add fields, modify templates, and style your cards. `list` shows each note type's field names, so agents don't have to guess `Front`/`Back`.

## Manage Collection (`manage_collection`)

Collection maintenance: AnkiWeb sync, version check, `.apkg` import/export, profiles and media files.

## Get Media File (`get_media_file`)

Retrieve media files (images, audio, etc.) from your Anki collection. AI assistants can analyze images directly (though they won't display in the UI).

## Control GUI (`control_gui`)

Drive the Anki desktop app: open the Card Browser with a search, open pre-filled Add Cards or Edit dialogs, start a deck review and answer cards on screen, or read the current card and the browser selection. These operations change what is shown in Anki (and `exit_anki` quits it), so prefer the other tools for anything that doesn't need the UI.

## Resources

The server also exposes read-only MCP resources under `anki:///` (deck names, note types, card and note details, review statistics) for clients that support resources.

## Prompt: writing good flashcards

The server also provides an MCP prompt, `writing_good_flashcards` (optional `topic` argument), with guidelines for effective cards: the minimum information principle, one fact per card, no yes/no questions, several angles on one idea, one cloze per list item in a fixed order, and only making cards for material you already understand. It is based on Andy Matuschak's [How to write good prompts](https://andymatuschak.org/prompts/) and SuperMemo's [Twenty rules of formulating knowledge](https://www.supermemo.com/en/blog/twenty-rules-of-formulating-knowledge). In Claude Code it is available as a slash command (`/mcp__anki__writing_good_flashcards`).

## Pagination

Many operations take `limit` and `offset` so large result sets don't flood the context window.
