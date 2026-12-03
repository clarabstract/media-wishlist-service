# Open questions

Places where the spec or the runtime left something open or looked
wrong, what was done instead, and what to decide. Written while
building the service unattended on 2026-12-02; nothing here has been
reviewed.

## Spec

1. **A title's length.** `spec/entities/item.yaml:22` gives the title
   `type: short-text`, and no scalar spec defines short text. A very
   long title would fail inside Postgres (the unique index on the title
   holds a few kilobytes at most) and come back as `Unexpected error.`
   *Done instead:* `addItem` refuses a title over 500 characters as bad
   input (`MAX_TITLE_LENGTH` in `src/handlers.ts`). *Decide:* the real
   limit, if any, and whether it belongs in a scalar spec.

2. **An empty title.** `title: String!` (`spec/schema.graphql`) accepts
   `""`, and on Connect an unset `title` *is* `""`, so a request that
   forgot the field would add an item with no title. The entity says
   the title is required (`spec/entities/item.yaml:23`). *Done instead:*
   `addItem` refuses an empty title as bad input. Nothing else about a
   title is checked: whitespace-only titles, control characters and
   so on are saved as given, because the entity marks it untrusted text
   to store and return, not to interpret (`spec/entities/item.yaml:25`).

3. **An empty list of statuses.** `spec/schema.graphql:61` says "every
   item, or only those in the statuses asked for and no others", and the
   argument is a nullable list (`spec/schema.graphql:64`). It doesn't
   say what `statuses: []` means; the old Connect baseline left it open
   too. *Done instead:* no `statuses` (null, or an unset `StatusesList`
   on Connect) lists every item; an empty list asks for no status and
   lists nothing. Recorded in `AGENTS.md` as not part of the baseline.

4. **Page sizes.** `first: Int` (`spec/schema.graphql:65`) has no
   default or maximum. *Done instead:* 50 by default, at most 100 a
   page (a larger `first` gives 100 and a `next`), and `first` under 1
   is bad input. Only a malformed cursor is bad input; any well-formed ID
   is accepted and only sets a position in the caller's own household's
   list (another household's data can't be reached).

5. **`markItemObtained` takes an idempotency key; the other two marks
   don't.** It is `@effect(kind: DESTRUCTIVE)` without `idempotent: true`
   (`spec/schema.graphql:153-154`), so the runtime adds an optional
   `idempotencyKey`, and a repeat without one fails with
   `AlreadyObtained` (`failed_precondition` on Connect). A script that
   retries `MarkItemObtained` after a lost answer should send a key, or
   treat `AlreadyObtained` on a retry as success. Nothing to change if
   that's the intent; it is in the README for the script's author.

## Runtime and fixture

6. **The contract has no shared `Item` message.** connect-surface's
   generator nests a copy of the item in each response
   (`AddItemResponse.Item`, `ItemsResponse.Items`,
   `MarkItemSearchingResponse.Item`, ...), as its README says ("What the
   contract looks like"). A script that wants one item type has to map
   each of them. Not a bug; a script author will notice. Left as
   generated.

7. **The runtime's own test fixture throws an unexpected error for a bad
   cursor.** `service-surfaces-host/test/fixtures/media-wishlist/service.ts:51`
   says "a handler has no way to report bad input", and line 58 throws a
   plain `Error`, which is answered as `Unexpected error.` (internal,
   logged). `badInput` is exported by the host now, so the comment is
   stale. This service uses `badInput` for a bad cursor. Fixture only;
   not changed.

## Outside this repository

8. **Scopes in Auth0.** The runtime requires `media-wishlist:read` for
   `items` and `media-wishlist:write` for every mutation. The Auth0
   Action (auth0-membership-stub) adds no scopes; the Auth0 API must
   define both and grant both to the chat client and to the script's
   machine-to-machine application. Not verified in a real tenant.

9. **A stranger gets 401, not 403.** For anyone but the owner and the
   script, the Action adds no claims, so the token has no user ID and the
   token check refuses it as unauthenticated (401 on MCP,
   `unauthenticated` on Connect), the same as no token. A token with a
   user ID and no household would get 403 / `permission_denied`; the
   tests cover both. Either way nothing about the list is revealed.
