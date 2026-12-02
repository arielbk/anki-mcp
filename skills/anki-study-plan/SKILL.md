---
name: anki-study-plan
description: Plan and track studying an Anki deck toward a goal. Use when the user wants to learn a deck by a date ("I have an exam on the 20th", "I want to finish this deck by March"), is struggling with a topic and wants it prioritized, asks "how am I doing with this deck?", "am I on track?", or wants their daily new-card load worked out. Sets the deck's daily limits and the order of new cards, and checks progress against the plan.
---

# Study plan

Two modes:

- **Plan**: the user has a deck and a goal (a date, and maybe weak topics). Work out a daily
  load, put the right cards first, and apply it to the deck.
- **Check-in**: "how am I doing?". Compare progress with the plan (or with a sensible pace if
  there is no plan), and adjust.

If the request mentions a date or a goal, plan. If it only asks how things are going, check in.

## Calling Anki

Anki must be open with the AnkiConnect add-on (code `2055492159`).

- If Anki MCP tools are available in this session (`manage_decks`, `get_analytics`, ...,
  with a prefix such as `mcp__anki__get_analytics` or, from the plugin, `mcp__plugin_anki_anki__get_analytics`), call them directly.
- Otherwise run the same tools from the shell. Names and arguments are identical:

  ```sh
  npx -y @arielbk/anki-mcp@latest call get_analytics '{"scope":"deck_overview","deckName":"Spanish"}'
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

## Gather the facts (both modes)

Run these and read them before saying anything:

1. `get_analytics` `{"scope":"deck_overview","deckName":"<deck>"}`: unseen (new) cards, the
   preset's `newPerDay`/`reviewsPerDay`, `unseenRunOut` (when the new cards run out at the current
   limit), retention and the tags failed most over the last 30 days.
2. `manage_flashcards` `{"operation":"find","query":"deck:\"<deck>\"","groupBy":"tag"}`: how many
   new vs seen cards each topic (tag) has.
3. `get_analytics` `{"scope":"reviews_by_day","deckName":"<deck>","days":14}`: how consistently
   they study, and their real daily review load.
4. `get_analytics` `{"scope":"trouble_cards","deckName":"<deck>","days":14}`: what they keep
   getting wrong.

Some outputs are JSON (`deck_overview`, `trouble_cards`); others are plain lines (`find`,
`reviews_by_day`, `get_config`). In `deck_overview`, the limits are under `limits.newPerDay` /
`limits.reviewsPerDay`, and retention is `lastDays.retentionPct` (deck-wide; there is no
per-topic retention).

Topics are usually tags. Ignore umbrella tags that cover most of the deck (e.g. `infra` on 96
of 166 cards): they top every list without saying anything. If the deck has no useful tags,
topics can come from a search (`deck:"X" front:*keyword*`), or ask the user how they think
about the topics.

## Plan

### 1. Pin down the goal

You need: the deck, the target date, and anything they're struggling with or want first. Ask
for the date if missing. Also ask roughly how much time a day they have if the numbers below look
tight.

### 2. Work out the daily load

- **Days available** = days from today to the target date. New cards should all be introduced
  well before the date so they get a few reviews: aim to finish them **about 1-2 weeks before**
  (for a span under 3 weeks, leave a third of it). For a span under a week, skip the buffer and
  say plainly that this is cramming: recognition, not long-term memory.
- **Minimum new per day** = unseen cards ÷ (days available − buffer), rounded up.
- **Don't slow them down.** If the current limit already finishes in time (`unseenRunOut.date`
  is on or before the done-by date), keep it: finishing early leaves more time for reviews.
  Mention the minimum only as the floor if they ever want a lighter load. Raise the limit only
  when the current pace finishes too late.
- **Review load**: each new card produces several reviews in its first weeks. Estimate the extra
  daily reviews as about **8 × new per day**, on top of the reviews already scheduled (the
  forecast from `get_analytics` `{"scope":"collection_stats","deckName":"<deck>","days":14}`,
  not past `reviews_by_day`, which is inflated by learning steps). Time is about **8-10 seconds
  per review**. Say this is a rule of thumb.
- **Reviews per day limit** must not cap this, or a backlog builds silently. Set it to at least
  2× the estimated daily reviews.

If the load is unrealistic (well over their time, or more than about 50 new cards a day), don't
just apply it. Offer choices: push the date, drop low-priority topics (suspend them with
`manage_scheduling` `{"operation":"suspend","query":"deck:\"X\" tag:Y is:new"}`), or accept that
some cards won't be seen by the date.

### 3. Order the new cards

Weak or high-priority topics go first:

1. Check how the deck gathers new cards: `manage_decks`
   `{"operation":"get_config","deckName":"<deck>"}` (look at `newGatherOrder`). Positions only
   count with `deck` or `ascending_position`.
2. Check the topic still has new cards:
   `manage_flashcards` `{"operation":"find","query":"deck:\"X\" tag:weak","groupBy":"state"}`.
   Reposition only moves new cards; on a topic with none it reports "nothing changed", which
   isn't an error.
3. Put the priority topic at the front: `manage_scheduling`
   `{"operation":"reposition","query":"deck:\"X\" tag:weak is:new","shift":true,"dryRun":true}`.
   For several topics in a chosen order, reposition the lowest-priority one first and the top
   priority last (each call goes to the front), or pass `cardIds` in the exact order.
4. If the gather order is random, switch it so the order holds:
   `manage_decks` `{"operation":"set_display_order","deckName":"X","newGatherOrder":"ascending_position"}`.

A topic they struggle with that is already seen (not new) can't be repositioned. Look at its
worst cards from `trouble_cards`: if a card fails because it's badly written, offer to rewrite
it (see the `anki-make-flashcards` skill's card-writing rules) or split it.

### 4. Confirm, then apply

Show the plan in a few lines before changing anything:

```
Deck: Interview prep (412 new, 180 seen)
Target: 2027-01-15 (44 days); new cards done by 2027-01-01
New cards: 14/day (was 20)
Expected reviews: ~110/day at peak, ~20 min/day; review limit 250/day
Order: postgres first, then concurrency, then the rest as they are
```

Once they agree:

1. `manage_decks` `{"operation":"set_limits","deckName":"X","newPerDay":14,"reviewsPerDay":250}`.
   If the deck shares an options preset, this clones a preset for this deck only; say so.
2. The `reposition` and `set_display_order` calls from step 3, without `dryRun`.
3. A parent deck's limit also caps its subdecks. If the deck is a subdeck, check the parent's
   limit with `get_config`.

### 5. Keep the plan

Anki has nowhere to store a target date. Give the user the plan summary and offer to save it
where they keep notes. A check-in needs the target date again, so ask for it if it isn't in the
conversation or their notes.

## Check-in

Using the facts gathered above:

1. **Pace**: with a target date (from the conversation or their notes), compare
   `unseenRunOut.date` with the "new cards done by" date (target minus the buffer) and say
   whether they're on track, ahead or behind, and by how many days. Without one, say when the
   new cards run out at the current limit, and ask whether they're aiming for a date; offer to
   plan if so.
2. **Consistency**: from `reviews_by_day`, count the days with zero reviews, not counting today
   (it isn't over). Missed days pile up reviews later; say how many and when.
3. **Weak spots**: the tags and worst cards from `trouble_cards`. A tag with more Agains than
   cards in the window is a weak spot; so is deck-wide `retentionPct` under about 80%. Name the
   worst cards and offer to fix or split badly written ones.
4. **Load**: `get_analytics` `{"scope":"collection_stats","deckName":"<deck>","days":14}`
   forecasts upcoming reviews. Warn about a coming spike.

Give a short verdict first ("On track: new cards finish on Jan 2, a day early. Postgres is the
weak spot: 61% correct this week."), then at most three concrete suggestions. Offer to apply
any change (a new `newPerDay`, reprioritising a topic) using the plan steps above.
