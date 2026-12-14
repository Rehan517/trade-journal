# Spec: tags

Status: #11 shipped (#55) · #12 draft, awaiting review · Issues: #11 (API),
#12 (UI) · Last updated: 2026-12-14

## Summary

Traders tag each trade with the **setups** they traded and the **mistakes**
they made, plus a short **mindset** note. Tags are user-defined and
reusable, so the stats (#18) can show which setups pay and what each mistake
costs.

Issue #11 adds the tag model, four routes to list, create, rename and
delete tags, and three new trade fields. Issue #12 adds the pickers and the
mindset field to the form, and its own UI section here. Areas for #11:
`packages/shared`, `apps/api` and `infra` (a table, four routes).

| Issue | Section                                  | Status  |
| ----- | ---------------------------------------- | ------- |
| #11   | Tag model, API, trade fields, infra      | Shipped |
| #12   | Pickers, mindset field, tags on the list | This PR |

## Additions beyond issue #11

The issue doesn't ask for these. Strike any I don't want before the code
starts.

| Addition                                                    | Why                                                                                                                                 |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Tag names match without case or extra spaces                | `FOMO`, `fomo` and `Fomo` as three tags would split one mistake's stats three ways                                                  |
| Tags live in their own DynamoDB table                       | The tag routes can't reach trades and the trade routes can't reach tags. One action per role on one resource (#6 decision 1)        |
| Limits: 40-character names, 10 tags per kind, 280-char note | Keeps rows and pickers readable on a phone, and bounds the item size. A "short" note per the issue                                  |
| A rename keeps the stored casing the trader typed           | `moved stop` can be renamed `Moved stop`. It's the same tag by the matching rule, so it isn't a duplicate                           |
| `resolveTags` in shared                                     | The list (#12), filters (#16) and stats (#18) all turn a trade's tag IDs into tags. One function handles deleted and wrong-kind IDs |

## Decisions (#11)

1. **A tag is `{ id, kind, name, createdAt, updatedAt }`.** `kind` is
   `setup` or `mistake`. `id` is `crypto.randomUUID()`, set by the server.
   Times are UTC ISO 8601, set by the server, equal on create.
2. **The kind never changes.** A rename changes only the name. A setup
   turned into a mistake would change what every trade tagged with it means
   in the stats. To move one, create the tag in the other kind and retag.
3. **Name rules** (`TagNameSchema` in `packages/shared/src/tags.ts`). The
   name is trimmed, and every run of whitespace inside it becomes one
   space. It must then be 1 to 40 characters and contain no control
   characters (`\p{Cc}`). The cleaned name is what's stored and shown.
   Its name key (decision 4) must also be at most 200 bytes of UTF-8,
   otherwise `Name is too long`. NFKC can turn one character into up to
   18, and the claim's sort key would pass DynamoDB's 1024-byte limit.
   Ordinary names, even 40 characters of emoji, stay under it.
4. **Names are unique per user and kind, ignoring case.**
   `tagNameKey(name)` is the name Unicode NFKC-normalized, then trimmed
   with whitespace runs collapsed again (NFKC can produce spaces), then
   `toLowerCase()`. Two tags of one kind can't share a key, so `FOMO` and
   `fomo` clash. A setup and a mistake can share a name, since they're
   separate lists.
5. **Uniqueness is enforced by a name claim item, written in the same
   transaction as the tag.** DynamoDB has no unique constraint on a
   non-key attribute. So every tag has a second item whose key is its kind
   and name key, and a write that would create a second claim fails its
   `attribute_not_exists(sk)` condition. Create, rename and delete each
   change the tag and its claim with one `TransactWriteItems`, so the two
   can't drift apart. Checking a list first and then writing would let two
   tabs create the same name.
6. **Trades store tag IDs, never names.** A rename changes one item and
   shows on every trade.
7. **Deleting a tag that's in use removes it from those trades.** The
   delete removes only the tag and its claim. Trades keep the ID, and
   every reader ignores an ID that isn't a current tag (decision 9). A tag
   created later with the same name gets a new ID, so old trades don't
   pick it back up. #12's confirmation warns that the tag comes off every
   trade it's on and that this can't be undone.

   Options considered:

   | Option                                    | Why not                                                                                                                                                                               |
   | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Refuse while any trade uses it (409)      | The trader would have to find and edit every tagged trade first. Counting uses means the tag routes read every trade                                                                  |
   | Delete it and rewrite every tagged trade  | The tag Lambda would need write access to trades. Rewriting hundreds of trades isn't atomic, so a timeout leaves some trades rewritten and some not. Decision 9 gives the same result |
   | Archive: hide from pickers, keep in stats | Keeps the history, but every picker, name check and stat has to handle archived tags, and the name stays taken. Worth adding later if a deleted tag's history is ever missed          |

8. **The server doesn't check that a trade's tag IDs exist.**
   `POST /trades` and `PATCH /trades/{id}` check only the format (decision
   10). Checking would give the trade roles read access to the tags table,
   and it would still race with a delete. An ID that was never a tag
   behaves like a deleted one: ignored when read. Every lookup uses the
   caller's `pk`, so another user's tag ID shows nothing.
9. **`resolveTags(ids, tags, kind)` in shared** returns the tags, in the
   trade's order, whose ID is in `ids` and whose kind is `kind`. Unknown
   IDs are skipped, and so is a mistake tag's ID in `setupTagIds`. #18
   counts a trade whose setup IDs resolve to nothing as untagged.
10. **Three new trade fields** in `TradeFieldsSchema`:

    | Field           | Type            | Required      | Rules                                                  |
    | --------------- | --------------- | ------------- | ------------------------------------------------------ |
    | `setupTagIds`   | array of UUIDs  | Defaults `[]` | At most 10. No repeats. Lowercased. Order kept as sent |
    | `mistakeTagIds` | array of UUIDs  | Defaults `[]` | As above                                               |
    | `mindset`       | string, max 280 | No            | Like `notes`: not trimmed. Can be removed on `PATCH`   |
    - `.default([])`, as `fees` uses `.default('0')`: a parsed `Trade`
      always has both arrays, input may leave them out, and a trade stored
      before #11 reads back with `[]`.
    - IDs are lowercased before the repeat check, so the same UUID in two
      cases is a repeat. Stored IDs are lowercase, like trade IDs.

    | Rule                    | Path                            | Message                           |
    | ----------------------- | ------------------------------- | --------------------------------- |
    | More than 10 IDs        | `setupTagIds` / `mistakeTagIds` | `Use at most 10 tags`             |
    | The same ID twice       | `setupTagIds` / `mistakeTagIds` | `Each tag can only be added once` |
    | An ID that isn't a UUID | `setupTagIds.<n>` / `…`         | Zod's UUID message                |

11. **On `PATCH /trades/{id}`, a tag array replaces the stored one.** This
    is the merge patch from #9 decision 1: arrays aren't merged. The arrays
    can't be `null`; `[]` clears them. `mindset` joins the removable
    fields, so `"mindset": null` removes it. `applyTradePatch` needs no
    change.
12. **The web app needs no change in #11.** `TradeViewSchema` gains the
    fields with their defaults, and the form doesn't send them until #12,
    so its diff (#9 decision 10) never includes them.

## API (#11)

Tags live in a new table, `TagsTable`, keyed `pk = USER#<sub>`. It holds
two kinds of item:

| Item       | `sk`                    | Other attributes                                          |
| ---------- | ----------------------- | --------------------------------------------------------- |
| Tag        | `TAG#<id>`              | `id`, `kind`, `name`, `nameKey`, `createdAt`, `updatedAt` |
| Name claim | `NAME#<kind>#<nameKey>` | `tagId`                                                   |

`nameKey` is stored on the tag so a rename or delete knows which claim to
remove. It's never returned.

| Route               | Lambda              | Success         | DynamoDB actions                   |
| ------------------- | ------------------- | --------------- | ---------------------------------- |
| `GET /tags`         | `ListTagsFunction`  | 200 `{ items }` | `Query`                            |
| `POST /tags`        | `CreateTagFunction` | 201 `Tag`       | `PutItem`                          |
| `PATCH /tags/{id}`  | `RenameTagFunction` | 200 `Tag`       | `GetItem`, `PutItem`, `DeleteItem` |
| `DELETE /tags/{id}` | `DeleteTagFunction` | 204, no body    | `GetItem`, `DeleteItem`            |

A `TransactWriteItems` call is authorized by the actions inside it
(`PutItem`, `DeleteItem`), so no role needs more than the table shows.

- **`GET /tags`** returns all of the caller's tags, both kinds, sorted by
  kind (`setup` first), then `nameKey`, then `id`. It queries
  `pk = :pk AND begins_with(sk, :tag)` with `:tag = "TAG#"` and
  `ConsistentRead`, following `LastEvaluatedKey` until every item is read.
  No client paging, as for symbols (#10). Name claims don't start with
  `TAG#`, so they're never read.
- **`POST /tags`** takes `CreateTagRequestSchema`, `{ kind, name }`,
  `.strict()`. One transaction:
  1. Put the tag, conditional on `attribute_not_exists(sk)`.
  2. Put its claim, conditional on `attribute_not_exists(sk)`.

  If the claim's condition fails, the answer is 409 "Tag already exists".
  If DynamoDB cancels it with `TransactionConflict` (another write to the
  same claim in flight), it's 409 "Tag changed while saving".

- **`PATCH /tags/{id}`** takes `RenameTagRequestSchema`, `{ name }`,
  `.strict()`. It reads the tag with `ConsistentRead`, then:
  - **Same name exactly:** 200 with the stored tag, and no write.
  - **Same name key** (a change of case or spacing): one `PutItem` of the
    tag with the new name, conditional on
    `attribute_exists(sk) AND updatedAt = :readUpdatedAt`. The claim
    stays.
  - **New name key:** one transaction:
    1. Put the tag with the new name and key, conditional as above.
    2. Delete the old claim, conditional on `tagId = :id`.
    3. Put the new claim, conditional on `attribute_not_exists(sk)`.

  `updatedAt` follows #9 decision 4: now, or 1 ms after the stored value if
  now isn't later. If the transaction is cancelled, the reasons are read in
  this order. If step 1 failed, the tag is read again: 404 if it's gone,
  otherwise 409 "Tag changed while saving". If step 3 failed, 409 "Tag
  already exists".

- **`DELETE /tags/{id}`** reads the tag with `ConsistentRead` (404 if it's
  not there), then one transaction:
  1. Delete the tag, conditional on
     `attribute_exists(sk) AND updatedAt = :readUpdatedAt`.
  2. Delete its claim, conditional on `tagId = :id`.

  If step 1 fails, the tag is read again: 404 if it's gone, otherwise 409
  "Tag changed while saving". Trades aren't touched (decision 7).

- Every key uses the caller's `pk`. One user can't see, rename or delete
  another's tags, and can't block a name in another user's list.
- Ids in the path are checked with `z.uuid()` and lowercased, as for
  trades. A non-UUID id is 404, checked before the body.
- Bodies are decoded as for trades (base64 when `isBase64Encoded`).
- **Shared** (`tags.ts`): `TagKindSchema`, `TagNameSchema`, `tagNameKey`,
  `TagSchema`, `ListTagsResponseSchema`, `CreateTagRequestSchema`,
  `RenameTagRequestSchema` and `resolveTags`. `trade.ts` and
  `trade-api.ts` gain the trade fields (decisions 10 and 11).
- **Store** (`TagStore`, with an in-memory version for the handler tests
  that enforces the same conditions):
  - `list(userId): Promise<Tag[]>`, sorted.
  - `get(userId, id, { consistent }): Promise<StoredTag | undefined>`,
    where `StoredTag` is a `Tag` with its `nameKey`.
  - `create(userId, tag)` throws `TagNameTakenError`.
  - `rename(userId, tag, expected)` throws `TagNameTakenError`,
    `TagNotFoundError` or `TagConflictError`.
  - `delete(userId, stored)` throws `TagNotFoundError` or
    `TagConflictError`.
  - Cancellation reasons are matched by their position in the
    transaction, never by message text.
- Items read back are parsed with `TagSchema`. One that fails is a server
  bug: it's logged and the answer is 500 (#6 decision 10).

### Errors

| Case                                               | Status | Body                                                  |
| -------------------------------------------------- | ------ | ----------------------------------------------------- |
| No access token, ID token, or no `sub`             | 401    | `{ message: "Unauthorized" }`                         |
| Body isn't JSON                                    | 400    | `{ message: "Body must be valid JSON" }`              |
| Body fails `CreateTagRequestSchema` / `RenameTag…` | 400    | `{ message: "Invalid tag", fieldErrors, formErrors }` |
| The name's key is already used in that kind        | 409    | `{ message: "Tag already exists" }`                   |
| A write lost a race with another write             | 409    | `{ message: "Tag changed while saving" }`             |
| Not found, another user's, or a non-UUID `id`      | 404    | `{ message: "Tag not found" }`                        |
| DynamoDB error or a stored item fails parsing      | 500    | `{ message: "Internal error" }`                       |

- The two 409s have different messages, so #12 can tell "pick the
  existing tag" apart from "reload and try again". On "Tag already exists"
  the client reloads `GET /tags` and uses the tag with the same key.
- A lost race is a lost condition on the tag, or a `TransactionConflict`
  cancellation at any position (two transactions on one item at once).
  Rename and delete then read the tag again and answer 404 or 409, as
  above. Reasons are matched by position and code, never by message.
- `notFound()` and `conflict()` in `apps/api/src/lib/http.ts` take the
  message, so the trade and tag handlers share them.
- `POST /trades` and `PATCH /trades/{id}` report the new field rules with
  their existing "Invalid trade" body.

## Infra (#11)

- **`TagsTable`**: a `TableV2` with `pk` and `sk` strings, on-demand
  billing, and the Trades table's removal policy. No indexes.
- One Lambda per route, each with `TABLE_NAME` set to the tags table and
  exactly the actions in the API table on its ARN. No `grant*` helpers.
- No tag role has any access to the Trades or Symbols tables, and no
  trade or symbol role has any access to the Tags table.
- Routes behind the JWT authorizer. CORS already allows `GET`, `POST`,
  `PATCH` and `DELETE`.
- The Trades table needs no change. DynamoDB items have no fixed shape, so
  the new attributes are written on the next create or edit.

## Automated tests (#11)

- **Shared** (`tags.test.ts`):
  - `TagNameSchema`: `"  Moved   stop "` becomes `"Moved stop"`. It
    rejects `""`, `"   "`, a 41-character name and a name with a tab or
    newline inside, and accepts exactly 40 characters.
  - `tagNameKey`: `FOMO`, `fomo` and `Fomo` share a key, and
    `ＦＯＭＯ` (full-width) matches them through NFKC. `Moved-stop` and
    `Moved stop` don't.
  - `resolveTags`: keeps the trade's order, skips unknown IDs, and skips a
    tag of the other kind.
- **Shared** (`trade.test.ts`, `trade-api.test.ts`): a trade without the
  new fields parses with `[]` and no `mindset`. 11 IDs, a repeated ID
  (also in two cases), a non-UUID and a 281-character `mindset` fail at the
  paths above. Uppercase IDs come back lowercase. `UpdateTradeRequestSchema`
  takes `[]` and `"mindset": null`, and rejects `"setupTagIds": null`.
- **Handlers** (in-memory store):
  - Round trip: create a setup and a mistake, then `GET /tags` returns
    both, sorted by kind then name, with no `nameKey`.
  - **Duplicates (acceptance):** a second `fomo` mistake after `FOMO` is
    409 "Tag already exists". A `FOMO` setup alongside the `FOMO` mistake
    is fine.
  - Rename: to a new name, then the old name can be created again. To a
    name that's taken is 409, and the tag keeps its old name. A change of
    case only is 200 and keeps the claim. The same name exactly is 200
    with `updatedAt` unchanged. `kind` in the body is 400.
  - Delete: 204, then it's gone from `GET /tags`, the name can be used
    again, and a second delete is 404.
  - **Delete in use:** a trade tagged with a deleted tag still returns
    its ID from `GET /trades/{id}`, and `resolveTags` against the new
    `GET /tags` drops it.
  - **Another user (acceptance):** user B's `GET /tags` doesn't include
    A's tags. B's rename and delete of A's tag are 404, and A's tag is
    unchanged. B can create a tag with the same name and kind as one of
    A's.
  - A race: the stored `updatedAt` changes between the read and the write,
    and the answer is 409 "Tag changed while saving".
  - 400 for a missing or unknown `kind`, a bad name, an unknown key and a
    body that isn't JSON. 404 for a non-UUID id, even with a bad body.
  - 401 on each route for the `GET /me` cases.
  - **Trades:** create with tag IDs and a mindset, and get them back.
    `PATCH` replaces the arrays, `[]` clears them and `"mindset": null`
    removes the note. The new field rules are 400 on both routes.
- **DynamoDB store** (`aws-sdk-client-mock`):
  - The list Query, with the caller's `pk`, `begins_with` on `TAG#`,
    `ConsistentRead`, and following `LastEvaluatedKey`.
  - Each transaction's items, keys and conditions, in the order above.
  - A `TransactionCanceledException` mapped by position to
    `TagNameTakenError`, `TagNotFoundError` or `TagConflictError`.
  - The trade `PutItem` stores the tag arrays as lists of strings, and an
    empty list as `[]`.
- **Infra:** the four routes use the JWT authorizer. Each tag role has
  exactly its actions on the tags table ARN and nothing on the Trades or
  Symbols tables. No trade or symbol role has anything on the tags table.
  The table has `pk` and `sk` and no indexes.

## Out of scope for #11

- All UI: the pickers, inline create, the mindset field, tags on the list
  and the suggested mistake tags (FOMO, moved stop, revenge trade,
  oversized). All #12. The API needs nothing special for suggestions: the
  client creates one with `POST /tags` the first time it's picked.
- Somewhere to rename and delete tags outside the form. #12 decides
  whether that's the picker or a section on the Settings page (#10).
- Merging two tags, changing a tag's kind (decision 2), colours or
  descriptions.
- Archiving tags instead of deleting them (decision 7).
- A limit on how many tags a user can create.
- Filtering trades by tag (#16) and the by-setup and by-mistake stats
  (#18).

## Pickers, mindset and tags on the list (#12)

The form gains a **Setups** picker, a **Mistakes** picker and a
**Mindset** field. The trade list shows each trade's tags, and Settings
gains a place to rename and delete them. Everything lives in `apps/web`.
**No API, shared schema or infra changes:** the routes and trade fields
are #11's, and the form validates with `CreateTradeRequestSchema` as
before (trades.md #7 decision 2). Tag names are checked in the browser
with `TagNameSchema`.

The acceptance bar is the issue's: tagging a trade adds no more than a
couple of taps. Picking an existing tag is one tap or one key press per
tag, and a new one is its name and Enter.

### Additions beyond issue #12

The issue doesn't ask for these. Strike any I don't want before the code
starts.

| Addition                                                            | Why                                                                                                                                |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| A **Tags** section on the Settings page to rename and delete tags   | The issue says the suggested tags are "all editable", and #11 left rename and delete to #12. The picker stays one-tap (decision 3) |
| Typing a name that already exists picks that tag instead of failing | `fomo` when `FOMO` exists is the same mistake (#11 decision 4). Picking it is what the trader meant                                |
| Text left in an add field is added when the trade is saved          | Typing `Breakout` then pressing Ctrl+Enter shouldn't silently save the trade without it                                            |
| The first change to a tag list drops IDs of deleted tags            | They're invisible (#11 decision 9). Sending them back keeps dead IDs on the trade forever                                          |
| Chip styling settled in the design system                           | system.md left it to #12, and the starting point's 32px height is under the 44px tap floor                                         |

### Decisions (#12)

1. **A picker is a row of chips, one per tag of its kind, plus an add
   field.** Every tag is on screen, so picking one is a single tap, with no
   menu to open or list to search. Chips are in `GET /tags` order (by name,
   ignoring case). A trader with dozens of setups gets several rows of
   chips. That's accepted for the MVP; filtering by typing is out of scope.

   Options considered:

   | Option                                    | Why not                                                                      |
   | ----------------------------------------- | ---------------------------------------------------------------------------- |
   | Combobox: type to filter, pick from list  | Two or three taps per tag on a phone (open, scroll or type, pick)            |
   | Native `<select multiple>`                | Unusable on desktop without Ctrl-click, and can't create a tag inline        |
   | Show only recent tags, "More…" for others | Another tap for the rest, and "recent" needs a store of what was picked when |

2. **Tags are created as soon as they're added, not when the trade is
   saved.** Enter in the add field sends `POST /tags`, and the new chip
   appears picked. Creating at save time would turn one save into several
   requests that can half fail. The cost is that a tag added to a trade
   that's then discarded stays in the list. Tags are cheap, and it can be
   deleted on the Settings page.
3. **Rename and delete live on the Settings page, not in the picker.** A
   chip does one thing on tap, which keeps tagging fast and keeps a
   destructive action out of the form. Settings already holds per-user
   lists the trader manages (#10's point values).
4. **The form holds tag IDs exactly as the trade stores them.**
   `FormValues` gains `setupTagIds: string[]`, `mistakeTagIds: string[]`
   and `mindset: string`. Edit and Close start from the trade's arrays as
   stored, deleted IDs included. Chips show `resolveTags(ids, tags, kind)`.
   - **Picking** a chip appends its ID. **Unpicking** removes it. Either
     way the new array is built from the resolved IDs, so the first change
     drops IDs that aren't current tags (deleted, or another user's).
   - Untouched arrays are equal to the trade's, so they're never in the
     diff and never dirty. An edit to the notes alone doesn't clean up
     dead IDs. That's harmless (#11 decision 8).
5. **Bodies** (trades.md #7 decision 12, #9 decision 10):
   - **New trade:** an empty tag array is left out (the schema defaults it
     to `[]`), and so is an empty mindset.
   - **Edit and Close:** an array is sent when its IDs or their order
     differ from the original. A list cleared to nothing is sent as `[]`,
     never `null`: `UpdateTradeRequestSchema` rejects a `null` array. A
     mindset cleared to empty is sent as `null`, like notes.
6. **Suggested mistakes** are FOMO, Moved stop, Revenge trade and
   Oversized. Each shows as a suggestion chip while the trader has no
   mistake tag with its `tagNameKey`. Picking one creates it with
   `POST /tags`, then picks it, so after first use it's an ordinary tag
   that can be renamed or deleted. Nothing is created until it's picked.
   Setups have no suggestions: setups are personal, mistakes are common.
   See the open questions for a deleted suggestion coming back.
7. **Tags load once per sign-in** with a `useTags` hook, the pattern of
   `useSymbols` (#10 decision 10). It's shared by the dialog, the trade
   list and Settings, and it applies creates, renames and deletes to its
   list without a reload. It reloads only on Retry, or on a 409 "Tag
   already exists" (#11 errors).
8. **Mindset is a textarea**, like Notes, so Enter adds a line
   and Ctrl+Enter saves (trades.md #7 decision 14). It isn't trimmed
   (#11 decision 10).
9. **On the trade list, setups and mistakes look different**: setups are
   filled chips, mistakes are outlined. In the form the picker's label says
   which is which, but a list row has no label. Neither is coloured (the
   design system's chip rule: a mistake is a fact, not an alarm).

### Form

The pickers and Mindset go between Stop | Target and Notes, so Tab order
is the reading order (trades.md #7 decision 14):

```
│ Stop  [4995     ] optional      Target [5020   ] optional│
│ Setups                                          optional │
│ (Breakout ✓) (Opening range) (VWAP reclaim) [New setup ] │
│ Mistakes                                        optional │
│ (FOMO ✓) (Moved stop) ┆+ Revenge trade┆ ┆+ Oversized┆    │
│ [New mistake  ]                                          │
│ Mindset [                       ] Notes [               ]│
```

- **Rows** (≥ 640px): Setups (full row), Mistakes (full row), then
  Mindset | Notes side by side, each 3 rows tall. Below 640px each takes a
  full row: Setups, Mistakes, Mindset, Notes.
- **Height:** the 1280 × 800 "nothing scrolls" rule (trades.md #7) holds
  with one row of chips per picker. More rows scroll the field area. The
  header, result strip and footer stay put, so Save is always on screen.
- **Labels:** "Setups" and "Mistakes" are each a `<fieldset>` legend,
  styled as a field label, with "optional" on the right.

#### Chips

| State               | Look                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| Not picked          | 36px tall, 8px radius, `--cell` fill, 1px `--line-strong` border, `--t-body` in `--ink`        |
| Picked              | `--ink` fill, `--bg` text, a ✓ after the name                                                  |
| Suggestion          | Transparent fill, 1px **dashed** `--line-strong` border, `--ink-label` text, a `+` before name |
| Adding              | As not picked, with "Adding…" for the name and `aria-busy="true"`                              |
| Unavailable (limit) | Dashed border, `--ink-faint` text, `aria-disabled="true"`                                      |

- Chips are `<button type="button" aria-pressed>`. A suggestion's name is
  "Add FOMO", and it isn't pressed.
- 8px gaps both ways. Each chip's hit area is 44px tall (4px of padding
  above and below the visible 36px), so adjacent rows' areas just meet,
  and at least 44px wide.
- A name is never cut: a 40-character name wraps inside its chip.
- The ✓ and `+` are the non-colour cue for picked and suggested.

#### Keyboard

- Each picker's chips are **one Tab stop** with a roving `tabindex`, as
  the segmented control is. Arrow keys move between chips, wrapping,
  and Home and End go to the first and last. Space or Enter toggles the
  chip. Tab enters on the first picked chip, or the first chip.
- The add field is the picker's second Tab stop. Enter there:
  - **Empty, or only spaces:** moves to the next field, as Enter does
    everywhere else. Save ignores a field of only spaces too.
  - **Text:** adds the tag (below). Focus stays in the field, so a second
    tag can be typed straight away.
- A picker with no tags yet (and, for Setups, no suggestions) is just the
  add field.

#### Adding a tag

The add field is a boxed input, 200px wide on ≥ 640px and full width
below, with the placeholder "New setup" / "New mistake",
`enterkeyhint="done"`, `autocomplete="off"` and a max length of 80, so a
pasted name with extra spaces still cleans down to 40. Its label is
visually hidden: "New setup name" / "New mistake name".

1. The text is parsed with `TagNameSchema`. A failure shows its copy
   (below) under the field and sends nothing.
2. If a tag of this kind has the same `tagNameKey`, it's picked (or stays
   picked) and the field clears. Nothing is sent.
3. Otherwise `POST /tags` with `{ kind, name }`. The field is read-only
   and a chip reading "Adding…" sits at the end of the row.
   - **201:** the tag joins the list at its sorted place, picked. The
     field clears.
   - **409 "Tag already exists":** `useTags` reloads, and the tag with the
     same key is picked. If it isn't there (deleted in between), the field
     shows "Couldn't add the tag. Try again." and keeps the text.
   - **400:** the field shows the name copy below. Shouldn't happen.
   - **401:** the session alert (trades.md #7 saving step 5).
   - **Anything else:** "Couldn't add the tag. Check your connection and
     try again." under the field, and the text stays.
4. A suggestion chip runs steps 3 onward with its own name.

While a tag is being added, Save is disabled and the shortcut does
nothing, as while saving.

**Save with text in an add field:** Save (or Ctrl+Enter) validates the
form as before, and an add field's text is validated with it. If all is
valid, each add field with text is added (steps 2 and 3), then the trade is
sent with those tags. If an add fails, nothing is sent, the error is under
its field and focus moves there.

#### The 10-tag limit

With 10 tags picked in one picker, its other chips (suggestions included)
and its add field become unavailable, and a hint under the picker reads
"Up to 10 setups per trade." / "Up to 10 mistakes per trade." in
`--t-hint`, `--ink-faint`. Unpicking one brings them back.

#### Loading and errors

| `useTags` state | Pickers show                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------- |
| Loading         | "Loading tags…" in a `role="status"` in each picker, and the add fields read-only             |
| Failed          | The Setups picker shows "Couldn't load your tags." with **Retry** (quiet). Mistakes is hidden |
| 401             | The session alert, as for a save                                                              |

The trade can still be saved while tags are loading or failed. The arrays
can't change then, so an edit doesn't send them (decision 4).

#### Mindset

| Cell    | Body field | Input                                       | Required |
| ------- | ---------- | ------------------------------------------- | -------- |
| Mindset | `mindset`  | `textarea`, 3 rows, max 280, no placeholder | No       |

- Below the field, a count "248 / 280" in `--t-hint`, `--ink-faint`
  appears once 240 characters are typed, linked with `aria-describedby`.
  It isn't live-announced.

#### Error copy

Added to the form's table (trades.md #7 decision 3). The coverage test
checks these messages too.

| Field / message                                           | Form shows                                    |
| --------------------------------------------------------- | --------------------------------------------- |
| `mindset` too long                                        | Mindset notes are 280 characters or fewer.    |
| `setupTagIds` "Use at most 10 tags"                       | Pick up to 10 setups.                         |
| `mistakeTagIds` "Use at most 10 tags"                     | Pick up to 10 mistakes.                       |
| `…TagIds` "Each tag can only be added once"               | (Can't happen from the pickers. Shown as is.) |
| `…TagIds.<n>` not a UUID                                  | (Can't happen from the pickers. Shown as is.) |
| Tag name "Use at most 40 characters" / "Name is too long" | Tag names are 40 characters or fewer.         |
| Tag name "Must not contain control characters"            | Tag names can't contain tabs or line breaks.  |

A server 400 on a tag array path goes to that picker's error slot, under
the chips.

#### Dialog

- **Discard question:** the tag arrays, Mindset and text in an add field
  all count as changes, in every mode. Discarding doesn't delete tags
  created while the dialog was open (decision 2).
- **Remembered defaults** (trades.md #7 decision 6) don't change: tags and
  mindset start empty on every New trade.

### Trade list

```
│ Nov 19 · 09:41  MES   ▲ Long   2   +$98.76  +1.98 R  Closed  (Breakout) ┆FOMO┆ +1 │
```

- **Desktop (≥ 900px):** a **Tags** column after Status, left aligned. It
  shows up to three chips, setups first, then mistakes, each in the
  trade's order, then "+N" for the rest.
- **640px to 899px:** the column shows one chip and "+N".
- **Phone cards:** a third line with every tag, wrapping, only when the
  trade has any.
- **List chips** are 24px tall, `--t-hint`, 6px radius, no ✓. Setups:
  `--raised` fill, `--ink` text, no border. Mistakes: transparent, 1px
  `--line-strong` border, `--ink-label` text. They aren't buttons, and the
  row's stretched edit button still covers them.
- **Screen readers:** the cell reads "Setups: Breakout. Mistakes: FOMO,
  and 1 more." with visually hidden prefixes. "+1" has the hidden text
  "and 1 more".
- A trade with no current tags shows an empty cell, not "—": "—" means a
  value that doesn't exist yet.
- Tags come from `useTags`. While it's loading or failed, the cells are
  empty and the list shows no extra alert. The form has the Retry.
- The column header is "TAGS". The caption doesn't change.

### Settings page: tags

Two sections after Point values, **Setups** and **Mistakes**, each its own
table panel with the #8 styling:

```
Setups
┌──────────────────────────────────────────────┐
│ Breakout                      [Rename] Delete │
│ Opening range                 [Rename] Delete │
└──────────────────────────────────────────────┘
Mistakes
┌──────────────────────────────────────────────┐
│ FOMO                          [Rename] Delete │
│ Delete Moved stop? It comes off every trade   │
│ it's on. This can't be undone.                │
│                      [Keep tag] [Delete tag]  │
└──────────────────────────────────────────────┘
```

- **Rows** are the kind's tags in `GET /tags` order. Captions (for screen
  readers): "Your setup tags" / "Your mistake tags". There's one column
  (Name) and the buttons, so no header row is shown.
- **Empty:** "No setups yet. Add one when you log a trade." (and the same
  for mistakes). Suggestions aren't listed here.
- **Rename** (ghost) works like a point value's Edit (#10): the name
  becomes a boxed field with **Save** and **Cancel**, Enter saves, Esc
  cancels, and focus returns to Rename. Client checks and copy are the
  add field's. Save sends `PATCH /tags/{id}` with `{ name }`.
  - **200:** the row updates. Toast "Tag renamed". A same-key change of
    case (`fomo` → `FOMO`) is an ordinary rename.
  - **409 "Tag already exists":** "You already have a mistake called
    FOMO." under the field, naming the existing tag as stored. The text
    stays.
  - **409 "Tag changed while saving":** "This tag changed while you were
    saving." and `useTags` reloads. The field keeps the text.
  - **404:** the row goes (reload), and the toast says "That tag had
    already been deleted."
- **Delete** (danger) swaps the row's buttons for the question
  **Delete Moved stop? It comes off every trade it's on. This can't be
  undone.** with **Keep tag** (ghost, focused) and **Delete tag**
  (danger). Esc and Keep tag go back with focus on Delete.
  - **204 or 404:** the row goes. Toast "Tag deleted". Focus moves to the
    next row's Rename, or the previous one's, or the section heading if
    the list is now empty.
  - **409:** "This tag changed while you were deleting. Try again." in the
    row, and `useTags` reloads.
  - **401:** the session alert. **Anything else:** "Couldn't delete the
    tag. Check your connection and try again." in the row, and the
    question stays.
- Tags can't be added here (out of scope). Loading, failed and 401 states
  follow #10's Settings states, with "Loading tags…" and "Couldn't load
  your tags." with Retry.
- Below 640px Rename and Delete go on a second line under the name.
  Nothing scrolls sideways at 320px, even with a 40-character name.

### Web code

- `api.ts` gains `listTags`, `createTag`, `renameTag` and `deleteTag`, in
  the pattern of the symbol functions. `deleteTag` resolves on a 204 or a 404. The error body is read for 409 as well as 400, so callers can tell
  "Tag already exists" from "Tag changed while saving" by the parsed
  message.
- `useTags(apiUrl, token, fetchFn?)` returns `{ tags, status, retry,
reload, applyCreated, applyRenamed, applyRemoved }`. `status` is
  `loading`, `ready`, `error` or `session`. Changes made while a load is
  in flight are kept when it lands, as in `useSymbols`.
- `tradeFormModel.ts`: `FormValues`, `buildBody`, `valuesFromTrade`,
  `diffBody` and the dirty fields gain the three fields (decisions 4 and
  5). `diffBody` compares arrays by contents and order.
- `SUGGESTED_MISTAKES` and the picker live in `TagPicker.tsx`. The list
  chips are a small `TradeTags` component used by the table and the cards.

### Automated tests (#12)

Vitest and Testing Library, with a stubbed `fetch` that serves
`GET /tags`.

- **Picking (acceptance):** on New trade, pick Breakout and FOMO with one
  click each and save. The body has `setupTagIds: [breakoutId]` and
  `mistakeTagIds: [fomoId]`. Clicking a picked chip unpicks it, and
  `aria-pressed` follows.
- **Keyboard:** Tab reaches each picker once, arrows move and wrap, Home
  and End work, Space and Enter toggle. Enter in an empty add field moves
  to the next field. Tab order is Stop, Target, Setups chips, New setup,
  Mistakes chips, New mistake, Mindset, Notes.
- **Inline creation (acceptance):** type "Opening range", press Enter: one
  `POST /tags` with `{ kind: "setup", name: "Opening range" }`, the chip
  appears picked in sorted order, the field clears and keeps focus.
  " opening RANGE " when Opening range exists picks it and sends
  nothing. A 409 reloads and picks the existing tag. A 500 shows the
  connection copy and keeps the text. A 41-character name shows "Tag names
  are 40 characters or fewer." and sends nothing.
- **Save with text in the add field:** the tag is created, then the trade
  is sent with its ID. If the create fails, no trade is sent.
- **Removing (acceptance):** Edit a trade with two setups, unpick one,
  save: the patch has `setupTagIds` with one ID. Unpick both: `[]`, not
  `null`. Change only the notes: the patch has no tag arrays.
- **Deleted IDs:** a trade with a deleted tag ID shows no chip for it.
  Picking another tag sends only current IDs. Not touching tags sends no
  array.
- **Suggestions:** a user with no mistake tags sees four suggestion chips.
  Picking "Add FOMO" creates it and picks it. A user with a `fomo` tag
  sees no FOMO suggestion. Setups have none.
- **Limit:** with 10 setups picked, the other chips and the add field are
  unavailable and the hint shows. Unpicking one restores them.
- **Mindset:** sent on create, left out when empty, `null` when cleared on
  edit, the counter appears at 240, and 281 characters shows the copy.
- **States:** loading and failed tags with Retry. The trade still saves
  without tags. A 401 from `GET /tags` shows the session alert.
- **Dialog:** picking a tag or typing a mindset makes Cancel ask to
  discard.
- **Error copy coverage:** includes the new messages.
- **Trade list:** chips in trade order, setups then mistakes, "+N" past
  the limit, the screen reader text, nothing for deleted IDs, an empty
  cell for no tags.
- **Settings:** rename with Enter and Esc, focus after each, the three
  409 and 404 outcomes, delete with its question and focus after it, and
  the empty, loading and error states.
- **`useTags`:** loads once per sign-in, applies changes, keeps changes
  made during a load, reloads on Retry.
- **`api.ts`:** the four requests and each status, with the 409 message
  in the error body.

### Manual check

- **Taps (acceptance):** log a closed trade on a phone with one existing
  setup and one existing mistake. Tagging adds two taps. Adding a new
  setup adds its name and one tap.
- **Desktop:** the same trade by keyboard only, still under a minute. At
  1280 × 800 with one row of chips per picker, nothing scrolls.
- **Widths:** the form, list and Settings at 1280px, 768px, 375px and
  320px, with a 40-character tag name. Nothing scrolls sideways.
- **Screen reader** (VoiceOver): a picker reads its legend, and each chip
  reads its name and pressed state.

### Out of scope for #12

- Filtering chips by typing, ordering by most used, and remembering the
  last trade's tags.
- Adding tags on the Settings page, merging tags and changing a tag's
  kind (#11 decision 2).
- Tags on the calendar, filtering the list by tag (#16) and the tag stats
  (#18).
- Colours or icons per tag.

## Open questions

- Is losing a deleted tag's history acceptable (decision 7)? This spec
  says yes: tags are cheap to make and a delete is usually a typo or a
  duplicate. If a deleted tag's history is ever missed, archive is the
  next step, and the stored IDs make it possible without migrating trades.
- A deleted suggestion comes back as a suggestion (#12 decision 6): delete
  Oversized and its dashed chip reappears. The issue says suggestions are
  "on first use", but first use can't be told apart from "deleted them
  all" without storing a flag. This spec accepts it: a suggestion costs
  nothing until it's picked. If it grates, a per-user "hide suggestions"
  flag is the fix, and it needs an API field.
- Should the list show tags between 640px and 899px at all (#12, one chip
  and "+N")? Hiding the column there would give the numbers more room.
