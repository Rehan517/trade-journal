# Spec: tags

Status: #11 draft, awaiting review · Issues: #11 (API), #12 (UI) ·
Last updated: 2026-12-10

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
| #11   | Tag model, API, trade fields, infra      | This PR |
| #12   | Pickers, mindset field, tags on the list | Later   |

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

## Open questions

- Is losing a deleted tag's history acceptable (decision 7)? This spec
  says yes: tags are cheap to make and a delete is usually a typo or a
  duplicate. If a deleted tag's history is ever missed, archive is the
  next step, and the stored IDs make it possible without migrating trades.
