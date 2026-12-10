---
name: anki-make-flashcards
description: Turn material into well-written Anki flashcards and add them to the right deck. Use when the user says "make flashcards", "make cards from this", "add this to Anki", "I want to remember this", "turn this chapter/article/our conversation into cards", or asks to capture what they just learned. Also use before you draft or suggest any card yourself (for example offering cards after a quiz, a lesson or a debugging session), and when the user asks whether something is worth a card or whether drafted cards are good. Picks an existing deck or proposes a new one, follows spaced-repetition card-writing rules, and shows the cards for review before importing.
---

# Make flashcards

Turn what the user wants to remember (this conversation, a file, notes, a page) into cards in
their Anki collection. Good cards matter more than many cards: a bad card costs review time for
months.

## Calling Anki

Anki must be open with the AnkiConnect add-on (code `2055492159`).

- If Anki MCP tools are available in this session (`manage_decks`, `manage_flashcards`, ...,
  with a prefix such as `mcp__anki__manage_decks` or, from the plugin, `mcp__plugin_anki_anki__manage_decks`), call them directly.
- Otherwise run the same tools from the shell. Names and arguments are identical:

  ```sh
  npx -y @arielbk/anki-mcp@latest call manage_decks '{"operation":"list"}'
  ```

  When the JSON contains single quotes or is long, pass `-` and a heredoc:

  ```sh
  npx -y @arielbk/anki-mcp@latest call manage_flashcards - <<'EOF'
  {"operation":"find","query":"deck:\"Spanish\" tag:verbs","groupBy":"state"}
  EOF
  ```

  `npx -y @arielbk/anki-mcp@latest tools <tool>` prints a tool's full parameters. A failed call
  exits non-zero with the reason on stderr. "Couldn't reach AnkiConnect" means Anki isn't
  running: ask the user to open it, then retry.

## Steps

### 1. Decide what is worth a card

- From a conversation: things the user learned, corrections to their mistakes, gotchas,
  definitions they asked about, decisions and the reasons for them. Skip chit-chat, things they
  clearly already know, and facts that are trivial to look up and not worth recalling.
- From a source: the ideas the user will want to recall in six months, not every sentence.
- Only card what the user understands. If something is still fuzzy, explain it first.
- If the scope is unclear or large, list the topics you plan to cover and let the user trim.

### 2. Pick the deck

1. `manage_decks` `{"operation":"list"}` to see the decks.
2. If one clearly fits (including a subdeck, `Parent::Child`), use it and say so. If none fits,
   propose a name (match the user's existing naming style) and ask before creating it. If two
   could fit, ask.
3. See which tags are already in use so new cards reuse them: in the deck for an existing deck
   (`manage_flashcards` `{"operation":"find","query":"deck:\"<deck>\"","groupBy":"tag"}`), or
   across the collection for a new one (`"query":"deck:*"`).
4. Check the **whole collection** for cards that already cover the same facts, a key term at a
   time: `manage_flashcards` `{"operation":"find","query":"<key term>"}`. Drop or reword
   duplicates; the server only catches exact first-field duplicates. If most of the material is
   already carded in another deck, say so: that deck is probably the right home.

### 3. Pick the note type

`manage_models` `{"operation":"list"}` shows each note type's fields. Default to `Basic`
(`Front`/`Back`) for questions with a short answer and `Cloze` (`Text`, `Back Extra`) for a fact
inside a sentence. Use the deck's existing note type if it has a clear convention. Use the exact
field names you see.

### 4. Write the cards

Follow [references/card-writing.md](references/card-writing.md). The short version:

- One small fact per card, and only one right answer.
- No yes/no questions and no "list all the..." cards; split them.
- Several cards from different angles for an important idea.
- Add a topic prefix when the question would be ambiguous out of context ("Postgres: ...").
- Fields are HTML: use `<code>`, `<br>`, `<b>`; write `&lt;` for a literal `<`.
- One batch can mix note types: give a note its own `modelName` (e.g. one `Cloze` note in a
  `Basic` batch).

Then re-read every card before showing it:

- Is it correct? Check each fact and which side of an exchange it describes (request vs
  response header, client vs server).
- Does it repeat another card in this batch? A Cloze card restating two Basic cards is a
  duplicate: keep one.

### 5. Show the cards for review

- Up to about 8 cards: show them inline as a numbered Front → Back list, and import with
  `notes` (no file needed).
- More: write them to a JSON file at an absolute path (the user's scratch or notes folder, or
  the system temp directory), e.g.
  `[{"fields":{"Front":"...","Back":"..."},"tags":["postgres"]}]`, show a short summary plus
  the path, and invite edits.

Wait for the user's go-ahead. Apply their edits.

### 6. Import

1. New deck: `manage_decks` `{"operation":"create","deckName":"<deck>"}` (add `newPerDay` if
   the user wants a separate daily limit for it).
2. Dry run first: `manage_flashcards`
   `{"operation":"create_batch","filePath":"/abs/cards.json","deckName":"<deck>","modelName":"Basic","tags":["<shared tag>"],"dryRun":true}`
   (or `notes` instead of `filePath` for an inline batch). Fix anything it reports.
3. Run it again without `dryRun`.

### 7. Report

Say how many cards were added, to which deck, with which tags, and anything skipped. If the user
is studying toward a date or a topic, offer to put the new cards first in the queue (see the
`anki-study-plan` skill).
