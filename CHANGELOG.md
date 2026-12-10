# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). When releasing, bump the version in
`package.json`, `server.json` and `.claude-plugin/plugin.json` (CI checks that they match), then publish a GitHub
release for the `vX.Y.Z` tag: the Publish workflow ships it to npm and the MCP registry.

## [Unreleased]

## [2.1.2] - 2026-12-10

### Fixed

- Agents now get the card-writing rules when they write cards on their own initiative. The
  `anki-make-flashcards` skill also triggers when the agent offers cards itself (after a quiz,
  lesson or debugging session) or the user asks whether something is worth a card, and
  `manage_flashcards` states the core rules in its description instead of only pointing to the
  `writing_good_flashcards` prompt, which agents can't fetch themselves.

## [2.1.1] - 2026-12-02

### Added

- A Claude Code plugin that installs the MCP server and the skills together:
  `/plugin install anki --marketplace arielbk/anki-mcp`.

### Changed

- The README leads with the MCP server again; the skills have their own section, with the
  shell command as their fallback when the server isn't set up.

## [2.1.0] - 2026-12-02

### Added

- Agent skills in `skills/`, installed with `npx skills add arielbk/anki-mcp`:
  `anki-make-flashcards` (turn a conversation or notes into cards in the right deck, following
  card-writing best practices), `anki-study-plan` (daily load and topic order to learn a deck by
  a date, plus progress check-ins) and `anki-quiz` (review cards in the chat and record the
  grades). They need no MCP setup: they call the tools through the new CLI, or use the MCP
  tools when the server is configured.
- A command line: `anki-mcp call <tool> '<json>'` runs one tool call in-process and prints the
  result (`-` reads the arguments from stdin), and `anki-mcp tools [tool]` lists the tools or
  shows one's description and input schema. Exit code 1 on a failed call, 2 on a usage error.

### Fixed

- `manage_scheduling` `find_due` and `check_status`, and the `anki:///cards/{ids}/due` resource,
  counted every new card as due (AnkiConnect `areDue` compares a new card's queue position with
  today). They now use Anki's `is:due` search, so they match Anki's own due counts.

## [2.0.0] - 2026-11-29

### Breaking

- Three tools are renamed to follow the `verb_noun` convention of the others: `study_session` →
  `manage_scheduling`, `anki_operations` → `manage_collection`, `anki_gui` → `control_gui`.
  Update permission allowlists that name the old tools (e.g. `mcp__anki__study_session`).
- `get_analytics` `deck_stats` is removed. It duplicated `manage_decks` `get_stats`, which also
  takes several decks.

### Added

- `manage_scheduling` `reposition`: sets the queue position of new cards so an agent can curate
  the order they're introduced. Takes ordered `cardIds`, or a `query` (keeping the current order),
  plus `start` (default: front of the deck's new queue), `step` and `shift`. Cards that aren't new,
  or that sit in a filtered deck, are skipped and listed, and their scheduling isn't touched.
  `dryRun: true` lists each card's planned position. The reply warns when a deck doesn't gather new
  cards by position. Changes sync to AnkiWeb.

### Changed

- Tool and operation descriptions now open with the question each read path answers (due counts
  per deck → `manage_decks` `get_stats`; due card IDs for a quiz → `manage_scheduling` `find_due`;
  progress and history → `get_analytics`; matching notes or counts by tag/state →
  `manage_flashcards` `find`), to cut down on picking the wrong tool.

## [1.3.0] - 2026-11-28

### Added

- `manage_decks` `set_display_order`: set a deck's new card gather order, new card sort order,
  review order, and new/review and interday learning mixes by name (e.g. `newGatherOrder:
"random_notes"`). Like `set_limits`, a preset shared with other decks is cloned for the
  deck first; the reply lists each change as old → new.
- `get_analytics` `collection_stats` adds `shownToday`: the new/learning/review counts Anki's
  deck list shows today after daily limits, per top-level deck (or per direct subdeck when
  `deckName` is set).
- `study_session` `suspend`, `unsuspend`, `forget` and `relearn`, `manage_decks` `move_cards`,
  and `manage_flashcards` `add_tags` / `remove_tags` take `query` (Anki search syntax) instead
  of IDs. The server finds the cards or notes and applies the change in chunks of 1,000, so
  "suspend this deck" is one call even for thousands of cards, and returns the count.
  `move_cards` also lists the decks the cards came from. `dryRun: true` reports the match
  count and a few sample IDs without writing; a query that matches nothing changes nothing.
- `manage_decks` `rename` (`deckName` → `newName`). Subdecks follow, cards keep their
  scheduling, and each deck keeps its options preset (a preset named after the old deck is
  renamed with it). It refuses to merge into an existing deck that has cards, and deletes the
  old decks only once they are empty; if it stops partway, the error lists what was already
  created and moved, and the old deck is left in place. Anki's "studied today" counters start fresh for the
  renamed deck, and deck descriptions are not copied.
- `manage_decks` `delete` takes `requireEmpty: true`, which refuses (and deletes nothing) if
  any of the decks has cards. Cards in filtered decks don't count: deleting a filtered deck
  returns them to their home decks, and the report says so.

### Changed

- `manage_decks` `get_config` returns a readable summary: which decks share the preset, daily
  limits, steps, leeches, burying, maximum interval, desired retention and display order with
  named values instead of numeric codes. FSRS parameters and the raw JSON need `raw: true`.
- `collection_stats` `forecastDue` reports the overdue backlog as `overdue` instead of adding
  it to today's count.
- `delete` reports how many cards each deck held, and names decks that weren't found.
- `dryRun: true` on an operation that doesn't support it (e.g. `manage_flashcards` `delete`)
  is rejected with an error instead of being ignored, so a "dry run" never writes.
- `manage_flashcards` and `manage_decks` descriptions point to `study_session` for
  suspend/unsuspend.

### Fixed

- `get_stats` no longer reports an existing deck as "Not found" when AnkiConnect's
  `getDeckStats` leaves it out. Anki hides an empty Default deck from its deck tree, which
  `getDeckStats` walks; such decks are now counted directly.

## [1.2.0] - 2026-11-28

### Added

- `manage_flashcards` `find` takes `include` (`fields`, `tags`, `deck`, `model`, `cards`,
  `state`) to choose what each note carries, plus `maxFieldChars` (default 120) for field
  text, which now has its HTML stripped. `state` reports each card's queue, interval, due
  date, reps, lapses and ease.
- `find` `groupBy` (`tag`, `deck`, `model`, `state`) returns counts over all matches
  (notes, cards, new and seen per group) instead of a listing.
- `find` `format: "json"` returns single-line JSON.
- `manage_decks` `get_stats` accepts `deckNames` (an array) as well as `deckName`.
- `get_analytics` scope `deck_overview`: one call for a deck's counts (seen vs unseen), its
  preset's daily limits, the date the unseen cards run out at the new/day limit, recent
  retention and the top tags by Again count.
- `get_analytics` scope `trouble_cards`: cards answered Again in the last `days`, grouped by
  tag, with the worst cards listed.
- `reviews_by_day` takes `days` (default 30), `since` and `deckName`, and returns one
  `YYYY-MM-DD: n` line per day, zero days included, plus a total.

### Changed

- `find` output is compact by default: one line per note with truncated field text, instead
  of IDs only (`include: []`) or pretty-printed JSON (`includeDetails`). Every listing shows
  the total and the next offset. Output is capped at about 20k characters, with a hint to
  narrow the query. `includeDetails: true` still works and now means every `include` option.
- `get_stats` returns one line per deck instead of pretty-printed JSON.
- `collection_stats` returns structured JSON (studied today, card counts, correct % by card
  type, due forecast, intervals) instead of Anki's HTML report, and takes `deckName`
  instead of depending on the deck selected in Anki. `wholeCollection` is ignored.
- `card_reviews` prints one line per review and returns a summary with narrowing hints when
  there are more than `limit` (default 300) reviews. Other scopes return unindented JSON.
- Deck-scoped analytics reject unknown deck names with a "did you mean" hint before calling
  AnkiConnect, since `getDeckStats` and `cardReviews` silently create missing decks.
- `card_reviews` includes subdecks of `deckName`, like the other deck-scoped scopes.

### Fixed

- `get_stats` matches results by deck ID, so subdecks with the same leaf name
  (`Spanish::Verbs`, `French::Verbs`) no longer get each other's numbers.
- Deck-scoped analytics include reviews of the deck's cards that are currently in a
  filtered deck.
- `collection_stats` and `deck_overview` count buried learning cards as learning, so the
  totals no longer drop them.

- `get_stats` no longer creates a deck when given a name that doesn't exist. AnkiConnect's
  `getDeckStats` creates unknown decks, so names are now checked first and missing ones
  reported.

## [1.1.0] - 2026-11-27

### Changed

- First 1.x release; the code is the same as 0.7.0. The version skips 1.0.0 because the
  Glama MCP directory already holds an auto-generated 1.0.0 release for this server,
  which would otherwise rank above every 0.x release.

## [0.7.0] - 2026-11-27

### Added

- Support for the stateless MCP 2026-07-28 revision (`server/discover`, per-request
  `_meta` envelope) over both stdio and HTTP. 2025-era clients that use the `initialize`
  handshake keep working unchanged.

### Changed

- Migrated from `@modelcontextprotocol/sdk` 1.x to the v2 SDK packages
  (`@modelcontextprotocol/server`, `/node`, `/express`). Tool names, descriptions,
  annotations, resource URIs and prompt names are unchanged. Tool input schemas now
  declare JSON Schema draft 2020-12 (the MCP default) instead of draft-07, and tools no
  longer advertise `execution.taskSupport`.
- **Breaking-ish (HTTP mode only):** HTTP mode is now stateless. No `Mcp-Session-Id` is
  issued, each request is served by a fresh server instance, and `GET`/`DELETE /mcp`
  (2025 session operations) return `405`. Clients that follow the spec handle this; one
  that requires a session ID will need updating. stdio mode is unaffected.
- HTTP mode on loopback now also rejects a browser `Origin` header from a foreign host;
  requests without an `Origin` header are still accepted.
- Shutdown messages go to stderr instead of stdout.
- Lint warnings fixed; ESLint and Vitest ignore local worktrees.
- The Publish workflow waits for a new version to appear on npm before registering it
  with the MCP registry.

## [0.6.0] - 2026-11-27

### Changed

- **Breaking:** the 18 `gui_*` tools are merged into a single `anki_gui` tool with an
  `operation` parameter (e.g. `gui_browse` becomes `anki_gui` with `operation: "browse"`).
  It has a full description, per-parameter docs and tool annotations.
- Resources are registered with titles, descriptions and MIME types. URIs are unchanged.
- The server reports the version from `package.json` instead of a hardcoded `0.4.2`.
- HTTP mode validates the `Host` header when bound to loopback (DNS rebinding protection);
  `ALLOWED_HOSTS` configures it for other binds.
- `server.json` moved to the 2025-12-11 MCP registry schema.
- Dependencies updated (MCP SDK 1.32, zod 4.6, express 5.3, eslint 10, tsup 9, TypeScript 6).

### Fixed

- Large `create_batch` calls could crash Anki and lose the whole batch. Notes are now sent
  in chunks (`chunkSize`, default 10), and a failure partway reports which notes were saved,
  which are unknown and which to resend.
- "fetch failed" is replaced by "Couldn't reach AnkiConnect at <url>. Is Anki running?";
  after a failed write the server checks whether Anki is down or rejected the request.
- `ANKI_CONNECT_HOST` / `ANKI_CONNECT_PORT` are now honoured.
- `manage_decks delete` with `deleteCards: false` now fails clearly (AnkiConnect always
  deletes the cards).
- HTTP mode rejected every `initialize` request with "Failed to initialize session".

### Added

- `create_batch`: per-note results with the reason each failed note was rejected
  (duplicate, unknown field, empty first field, ...), top-level `deckName`/`modelName`/`tags`
  defaults, `allowDuplicate`/`duplicateScope`, `dryRun`, and duplicate detection within the batch.
  Field names match case-insensitively.
- Import notes from a file: `create_batch` with an absolute `filePath` to JSON, CSV, TSV or an
  Anki `.txt` export.
- Per-deck daily limits: `manage_decks set_limits` and `newPerDay`/`reviewsPerDay` on `create`.
  A preset shared with other decks is cloned first, so other decks are unchanged.
- `writing_good_flashcards` MCP prompt.
- `manage_models list` shows each note type's field names.
- All tools have titles and annotations (read-only, destructive, idempotent, open-world).
- Unit and integration tests (vitest).
- GitHub Actions CI (typecheck, lint, format, build, stdio smoke test) on Node 20/22/24.
- `Dockerfile` for container builds and MCP directory introspection.

### Removed

- Unused legacy per-endpoint tool modules (they were no longer registered).
- The unused `days` parameter of `study_session`.

## [0.5.0] - 2026-05-23

### Added

- Register the GUI tools (`gui_*`) on the server.
- Glama server metadata (`glama.json`) and fuller tool descriptions.

### Changed

- MCP SDK ^1.29, zod ^4, express ^5, MCP Inspector ^0.21. Node 20 or newer is required.

## [0.4.2] - 2025-10-23

### Added

- Pagination for large result sets and a richer media response format.

## [0.4.1] - 2025-10-23

### Added

- `get_media_file` tool to retrieve media as base64 (images are returned as image content).

## [0.4.0] - 2025-10-23

### Changed

- Consolidated the per-endpoint tools into a small set of high-level tools.
- Streamable HTTP transport (`--http`).
- MCP registry `server.json` and license added.

## [0.3.1] - 2025-07-08

- Expanded server functionality and development tooling.

[Unreleased]: https://github.com/arielbk/anki-mcp/compare/v2.1.2...HEAD
[2.1.2]: https://github.com/arielbk/anki-mcp/compare/v2.1.1...v2.1.2
[2.1.1]: https://github.com/arielbk/anki-mcp/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/arielbk/anki-mcp/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/arielbk/anki-mcp/compare/v1.3.0...v2.0.0
[1.3.0]: https://github.com/arielbk/anki-mcp/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/arielbk/anki-mcp/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/arielbk/anki-mcp/compare/v0.7.0...v1.1.0
[0.7.0]: https://github.com/arielbk/anki-mcp/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/arielbk/anki-mcp/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/arielbk/anki-mcp/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/arielbk/anki-mcp/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/arielbk/anki-mcp/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/arielbk/anki-mcp/releases/tag/v0.4.0
[0.3.1]: https://www.npmjs.com/package/@arielbk/anki-mcp/v/0.3.1
