# Anki MCP

[![npm](https://img.shields.io/npm/v/@arielbk/anki-mcp.svg)](https://npmjs.com/package/@arielbk/anki-mcp)
[![CI](https://github.com/arielbk/anki-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/arielbk/anki-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Glama score](https://glama.ai/mcp/servers/arielbk/anki-mcp/badges/score.svg)](https://glama.ai/mcp/servers/arielbk/anki-mcp)

An [MCP](https://modelcontextprotocol.io) server for [Anki](https://apps.ankiweb.net/), with optional skills that teach your agent good study workflows. Your agent can quiz you, turn your notes into cards, plan your studying toward a date, tell you what you keep getting wrong, and tidy up your decks, all against your real collection.

## Install

You need Anki running with the [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on (in Anki: **Tools → Add-ons → Get Add-ons…**, code `2055492159`, then restart Anki), and Node.js 20+.

Then add the server to your agent:

```bash
npx add-mcp @arielbk/anki-mcp --name anki -g
```

[`add-mcp`](https://add-mcp.com) writes the config for Claude Code, Codex, Cursor, VS Code, Claude Desktop and about 20 other agents. To set it up by hand instead, any MCP client takes this:

```json
{
  "mcpServers": {
    "anki": { "command": "npx", "args": ["-y", "@arielbk/anki-mcp"] }
  }
}
```

Or with your agent's own CLI:

```bash
claude mcp add --scope user anki -- npx -y @arielbk/anki-mcp
codex mcp add anki -- npx -y @arielbk/anki-mcp
```

On Claude Code you can install the server and the [skills](#skills) together as a plugin instead:

```
/plugin install anki --marketplace arielbk/anki-mcp
```

Start a new session, then ask _"what's due in Anki today?"_ to check it works.

## Things to try

- _"Quiz me on 10 cards from my Japanese deck."_
- _"Turn this chapter into cards. Write them to a file first so I can check them."_
- _"What have I been getting wrong this week?"_
- _"I've got an exam on January 10th and I'm struggling with cardiology. Make me a study plan."_
- _"How am I doing with my Japanese deck?"_
- _"Pause my Spanish deck for now."_
- _"Give my interview prep deck its own limit of 15 new cards a day."_

## What's in the box

Eight tools, each with a handful of operations:

| Tool                | For                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| `manage_flashcards` | Create, find, edit, tag and delete notes. Batch import from JSON, CSV or TSV, with a dry run.    |
| `manage_scheduling` | Due cards, answering, suspend/unsuspend, forget, relearn, and the order new cards come in.       |
| `manage_decks`      | Create, rename and delete decks, move cards, today's due counts, per-deck limits, display order. |
| `get_analytics`     | Progress and review history: deck overviews, trouble cards, reviews per day, forecasts.          |
| `manage_models`     | Note types: fields, templates, styling.                                                          |
| `manage_collection` | AnkiWeb sync, `.apkg` import/export, profiles, media.                                            |
| `get_media_file`    | Read an image or audio file from your collection.                                                |
| `control_gui`       | Drive the Anki app itself: open the browser, add or edit dialogs, review on screen.              |

There's also a `writing_good_flashcards` prompt (card-writing guidelines based on Andy Matuschak's and SuperMemo's advice) and read-only `anki:///` resources.

Bulk operations take an Anki search query, so _"suspend everything in this deck"_ is one call however big the deck is, and they support `dryRun` so you can see what would change first.

The full parameter reference is in [docs/tools.md](docs/tools.md). Upgrading from 1.x? Three tools were renamed; see the notes at the top of that page.

## Skills

The tools let your agent do things in Anki; the skills teach it how to do them well. Each one is a workflow with the judgment built in:

| Skill                  | Use it to                                                                                                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anki-make-flashcards` | Turn a conversation, notes or a file into cards. It picks an existing deck or proposes one, follows card-writing best practices, and shows you the cards before importing. |
| `anki-study-plan`      | Learn a deck by a date. It works out how many new cards a day you need, puts the topics you struggle with first, and checks in on how you're doing.                        |
| `anki-quiz`            | Review cards in the chat. It asks, grades your answer honestly and records it in Anki, or runs a practice round that leaves your schedule alone.                           |

On Claude Code, the [plugin](#install) includes them. For Codex, Cursor and other agents that support [Agent Skills](https://agentskills.io):

```bash
npx skills add arielbk/anki-mcp
```

The skills use the MCP tools when the server is set up. Without it, they fall back to running the same tools from the shell, so they work on their own too:

```bash
npx -y @arielbk/anki-mcp@latest call manage_decks '{"operation":"list"}'
npx -y @arielbk/anki-mcp@latest tools manage_decks   # a tool's description and parameters
```

See [the command line section](docs/tools.md#command-line) of the reference for details.

## Configuration

| Variable            | Default     | Purpose                                                                      |
| ------------------- | ----------- | ---------------------------------------------------------------------------- |
| `ANKI_CONNECT_HOST` | `localhost` | Where AnkiConnect is running                                                 |
| `ANKI_CONNECT_PORT` | `8765`      | AnkiConnect's port                                                           |
| `ALLOWED_HOSTS`     | (none)      | Comma-separated `Host` allowlist when serving HTTP on non-loopback addresses |

The server uses stdio by default. For Streamable HTTP, run `npx @arielbk/anki-mcp --http --host=127.0.0.1 --port=3000` and connect to `http://127.0.0.1:3000/mcp`. HTTP mode is stateless and rejects requests from other hosts and origins on loopback (DNS rebinding protection). Both the 2026-07-28 protocol revision and the 2025-era `initialize` handshake are supported.

## Troubleshooting

- **"Couldn't reach AnkiConnect"**: Anki isn't running, or AnkiConnect isn't installed. Start Anki and try again. If a batch import was cut off, its result lists which notes were saved and which to resend.
- **Skills or tools don't show up**: most agents only load skills and MCP servers when a session starts, so start a new one.
- **Something works in the Anki app but not here**: update AnkiConnect. Some features need version 25.2.25.0 or newer.

## Development

```bash
pnpm install
pnpm dev        # watch mode
pnpm test       # AnkiConnect is mocked; tests never touch your collection
pnpm typecheck && pnpm lint && pnpm format:check   # what CI runs
pnpm build && pnpm inspect   # try the tools in the MCP Inspector
node dist/index.js call manage_decks '{"operation":"list"}'   # or one call from the shell
```

The skills live in [`skills/`](skills/). A test checks that every operation they mention exists, so renaming one fails CI until the skills are updated.

Issues and PRs are welcome.

## Thanks

Built on [yanki-connect](https://github.com/kitschpatrol/yanki-connect), a fully typed AnkiConnect client, and of course [AnkiConnect](https://github.com/FooSoft/anki-connect) itself.

MIT licensed.
