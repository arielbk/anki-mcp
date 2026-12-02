# Writing good flashcards

Sources: Andy Matuschak, "How to write good prompts: using spaced repetition to create
understanding" (https://andymatuschak.org/prompts/) and Piotr Wozniak / SuperMemo, "Effective
learning: Twenty rules of formulating knowledge"
(https://www.supermemo.com/en/blog/twenty-rules-of-formulating-knowledge).

## Rules

<!-- Kept in sync with FLASHCARD_GUIDELINES in src/prompts/index.ts (a test checks it). -->

1. **Understand before you memorize.** Only make cards for material the learner already understands. If the source is unclear, explain it first instead of turning confusion into cards.
2. **Minimum information principle.** Each card asks for one small, precise fact. Split anything that needs a paragraph to answer into several cards.
3. **One fact per card, one answer per question.** The answer should be the same every time; avoid "name some..." or "what are the features of...".
4. **No yes/no or true/false questions.** They can be guessed and teach little. Ask "what", "why", "how", "when" instead.
5. **Lists: one blank per item, in a fixed order.** For an enumeration, write one cloze per item and keep the list order constant so the context stays stable. Avoid sets that must be recalled whole.
6. **Several angles on one idea.** Write a few cards that approach an important idea differently: definition, example, cause and effect, contrast with a neighbour, application.
7. **Make retrieval effortful but focused.** The question should cue exactly one answer without giving it away.
8. **Use context cues and keep wording short.** Prefix with the topic when the question could be ambiguous ("CSS: ..."). Cut every word that doesn't help recall.
9. **Prefer cloze deletions for facts embedded in a sentence**, and Basic (front/back) cards for questions with a short answer.
10. **Personalise and add examples or images** where they make the memory more vivid; keep sources or links in a non-tested field.
11. **Avoid interference.** Similar cards should be made clearly distinguishable.

## Before and after

| Weak card                                                    | Why                                 | Better                                                                                                              |
| ------------------------------------------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Q: What are the ACID properties? A: Atomicity, Consistency…  | Whole list recalled at once         | Four cloze cards: "ACID: the A is {{c1::atomicity}}", one per letter, same sentence each time                       |
| Q: Is `const` in JS immutable? A: No                         | Yes/no, guessable                   | Q: JS: what does `const` prevent? A: Reassigning the binding (the object can still change)                          |
| Q: Explain how HTTPS works. A: (a paragraph)                 | Many facts, answer changes each day | Separate cards: what the handshake agrees on, what the certificate proves, why symmetric keys are used for the data |
| Q: What does `map` return? A: A new array                    | Ambiguous out of context            | Q: JS `Array.prototype.map`: what does it return? A: A new array of the callback's results                          |
| Q: Lock level for ALTER TABLE? / Q: Lock level for an index? | Near-identical cards get confused   | Name the contrast: "Postgres: which lock does `CREATE INDEX` (without CONCURRENTLY) take, and what does it block?"  |

## Cards from a conversation

- A mistake the user made and got corrected is the best kind of card: ask for the corrected fact,
  not "what was wrong".
- Turn a "why" explanation into a cause → effect card ("Why does X happen?" → the one-line
  reason), plus a card for the fact itself.
- Capture the user's own example when one came up; it makes the card stick.

## Cloze format

`Cloze` notes put the deletions in the `Text` field: `{{c1::answer}}`, or `{{c1::answer::hint}}`.
Use a different number (`c2`, `c3`) for each card you want; the same number hides several blanks
on one card.

## Code and technical cards

- Wrap code in `<code>` and keep snippets to a line or two. Ask about one behaviour of the code,
  not "what does this do?".
- Commands: ask for the command from the goal ("Postgres: build an index without blocking
  writes?" → `CREATE INDEX CONCURRENTLY`), not the other way round only.
- Version-specific facts get the version in the question.
