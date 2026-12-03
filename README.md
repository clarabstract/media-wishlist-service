# media-wishlist-service

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed: written by Claude, an AI coding agent,
> unattended; no human has read the code.** It has tests through real MCP
> and Connect clients with real signed tokens against a real PostgreSQL 18,
> but it has never run against a real Auth0 tenant or been deployed. Details
> in [AI-DECLARATION.md](AI-DECLARATION.md); open points in
> [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md).

Keeps one household's wishlist of movies, show seasons and games, each with
its status (new, searching, obtaining, obtained). The owner adds, lists and
removes items from chat over MCP; a script that obtains items lists them by
status and records how each one is going, over Connect. Titles are saved
exactly as given: the service doesn't check that a title exists, apply
naming rules, or obtain anything.

It is built on the framework runtime
([service-surfaces-host](../service-surfaces-host) and the packages it
uses) and adds no server, protocol or token-check code of its own. What is
here: the spec (`spec/`, written beforehand), six handlers
(`src/handlers.ts`), the item table (`db/item.sql`), the settings and entry
point (`src/settings.ts`, `src/main.ts`), and the generated Connect contract
(`contract/`, `src/gen/`).

## Who calls it

| Caller | Credential | Role | Reaches it over |
| --- | --- | --- | --- |
| The owner, from chat (claude.ai or the Claude app) | the owner's sign-in | `CHAT` | MCP, `POST /mcp` |
| The script that obtains items | one service credential (client credentials) | `SCRIPT` | Connect protocol or gRPC-Web, on HTTP/1.1, `/media_wishlist.v1.MediaWishlistService/<Method>` |

One owner, one household, and no way to add users. The service issues and
stores no credentials: tokens come from Auth0, and the household, user IDs
and roles come from the Auth0 Action in
[auth0-membership-stub](../auth0-membership-stub). Anyone else who signs in
gets a token with no user and no household, and every call is refused (401
on MCP, `unauthenticated` on Connect) without anything about the list in
the answer. Both tokens must also carry the scopes `media-wishlist:read`
(for `items`) and `media-wishlist:write` (for every change), granted in
Auth0.

| Operation | Connect method | `CHAT` | `SCRIPT` |
| --- | --- | --- | --- |
| `items` (by status, a page at a time) | `Items` | yes | yes |
| `addItem` | `AddItem` | yes | refused |
| `removeItem` | `RemoveItem` | yes | refused |
| `markItemSearching` | `MarkItemSearching` | refused | yes |
| `markItemObtaining` | `MarkItemObtaining` | refused | yes |
| `markItemObtained` | `MarkItemObtained` | refused | yes |

GraphQL, REST and JSON-RPC are switched off: `/graphql`, `/api/...` and
`/jsonrpc` answer like any unknown path (401 without a token, 404 with one).
There is no HTTP/2 port, so no native gRPC.

## What the operations do

From `spec/schema.graphql` and `spec/entities/item.yaml`:

- **A title is the item's identity**, compared character for character
  (no trimming, case folding or Unicode normalisation), whatever the kind or
  status. `addItem` of a title already on the list changes nothing and
  answers `TitleTaken` with the existing item and its status. The database
  enforces this with a unique key on the title, so two adds of one title at
  the same moment can't both succeed: one wins, the other gets
  `TitleTaken`.
- `removeItem` removes an item whatever its status, and frees its title.
  An unknown ID is `NotFound`.
- **Marks:** searching and obtaining can be set in either order, any
  number of times; obtained is final, and every later mark fails with its
  declared error (`SearchingAfterObtained`, `ObtainingAfterObtained`,
  `AlreadyObtained`). Nothing sets an item back to new. An unknown ID is
  `NotFound`.
- `items` lists every item when no statuses are given, only the items in
  the statuses asked for otherwise, and nothing for an empty list. It pages
  roughly in the order items were added: `first` items (50 by default, at
  most 100), then pass `next` as `after`; `next` is absent on the last page.
  An item added while a script is partway through a pass may only appear in
  the next pass, because an ID is made when the handler runs, not when it
  commits.
- Choices the spec left open (in [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md)): an
  empty title, one over 500 characters and one that isn't well-formed
  Unicode (an unpaired surrogate) are refused as bad input; so are a page
  size under 1 and a malformed cursor. Any well-formed ID is accepted as a
  cursor and only sets a position in the caller's own household's list;
  another household's data can't be reached with it.

## Settings

Environment variables only, all required. The service won't start without
any of them, and names every one that's missing.

| Variable | What | Example (fake) |
| --- | --- | --- |
| `DATABASE_URL` | postgres URL for the service's own login, which owns no tables | `postgres://wishlist_service:...@db.example.test:5432/wishlist` |
| `AUTH_ISSUER` | the token issuer, exactly as tokens' `iss` names it | `https://example.eu.auth0.com/` |
| `AUTH_JWKS_URL` | the issuer's key set, on the issuer's own origin | `https://example.eu.auth0.com/.well-known/jwks.json` |
| `AUTH_CLAIM_NAMESPACE` | the namespace the Auth0 Action writes its claims under (its `CLAIM_NAMESPACE`) | `https://claims.example.test/` |
| `PUBLIC_BASE_URL` | the service's public https origin; tokens must name `<PUBLIC_BASE_URL>/mcp` as their audience (the Action's `SERVICE_AUDIENCE`) | `https://wishlist.example.test` |
| `PORT` | the HTTP/1.1 port | `8080` |

It always runs in production mode: https issuer, key URL and public
address only. Everything else (body limit, timeouts, pool) is the
runtime's default, except a database pool of 5 connections.

```
npm install
npm start
```

## One-time database setup

PostgreSQL 15 or later, connected directly or through a pooler in session
mode (not transaction mode; see [pg-tenant-guard](../pg-tenant-guard)).
Two logins: one that owns the tables and runs the migration, and the
service's own, which owns nothing and can't bypass row-level security. The
service checks this at startup and refuses to start otherwise.

As a superuser (names are examples; pick your own passwords):

```sql
CREATE ROLE wishlist_owner LOGIN PASSWORD '...' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE wishlist_service LOGIN PASSWORD '...' NOSUPERUSER NOBYPASSRLS;
CREATE DATABASE wishlist OWNER wishlist_owner ENCODING 'UTF8' TEMPLATE template0;
```

The service also checks at startup that the database is `UTF8` (titles are
compared character for character) and that its login's transactions run at
`read committed` (the default), and refuses to start otherwise. `addItem`
depends on the second: an add that loses a race waits for the winner, then
reads again and answers `TitleTaken`; at `repeatable read` or `serializable`
it would fail with a serialization error instead. So don't set
`default_transaction_isolation` on the login or the database.

Don't make `wishlist_service` a member of `wishlist_owner`, and don't give
it `ALL` on the tables or any `app.*` setting by `ALTER ROLE` or
`ALTER DATABASE`.

Then run the migration once, as the owner, on the empty database. It creates
the `item` table and the runtime's `idempotency_key` table, with row-level
security, and grants the service login `SELECT, INSERT, UPDATE, DELETE` on
`item` and `SELECT, INSERT, UPDATE` on `idempotency_key`. It runs in one
transaction: if it fails, nothing is changed.

```powershell
$env:MIGRATION_DATABASE_URL = 'postgres://wishlist_owner:...@db.example.test:5432/wishlist'
$env:SERVICE_LOGIN = 'wishlist_service'
npm run migrate
```

(`MIGRATION_DATABASE_URL=... SERVICE_LOGIN=... npm run migrate` in a POSIX
shell.) There is no migration tracking: this is the only migration so far.

## The Connect contract (for the script's author)

**`contract/media_wishlist.proto`** is the contract to hand over; the lock
file next to it (`media_wishlist.proto.lock.json`) keeps field and enum
numbers stable and must never be edited or deleted. Both are written from
`spec/` by connect-surface's generator, and `src/gen/` by `buf generate`:

```
npm run contract
```

Commit all three after a spec change. `npm test` fails if the committed
contract isn't what the generator writes, or if the baseline in
[AGENTS.md](AGENTS.md) differs from it. AGENTS.md also lists the behaviours
a script can rely on and the rule to warn before breaking them.

For the script:

- Package `media_wishlist.v1`, service `MediaWishlistService`. Call it over
  the Connect protocol (JSON or binary) or gRPC-Web, on HTTP/1.1, with
  `Authorization: Bearer <token>`. `Items` can also be called with a Connect
  GET.
- Enum values travel as `ITEM_KIND_MOVIE`, `ITEM_STATUS_NEW` and so on.
  IDs are 26 lowercase Crockford base32 characters.
- Leave `statuses` unset to list every item; set it to
  `{ "items": ["ITEM_STATUS_NEW"] }` for new items only.
- Errors: a declared error is a Connect error with a detail of its type.
  A mark after obtained is `failed_precondition` with a
  `SearchingAfterObtained`, `ObtainingAfterObtained` or `AlreadyObtained`
  detail; an unknown ID is `not_found` with a `NotFound` detail; an ID that
  isn't an ID at all is `invalid_argument`; a method the role can't call is
  `permission_denied`.
- `MarkItemObtained` isn't idempotent: repeating it fails with
  `AlreadyObtained`. To retry safely after a lost answer, send the same
  `idempotency_key` with each try, and the first result comes back.

How it differs from the hand-written baseline of 2026-11-09, replaced on
2026-12-02:

| | 2026-11-09 baseline | Generated contract |
| --- | --- | --- |
| `Items` returns | `ItemPage` | `ItemsResponse` (`items` = 1, `next` = 2) |
| The item | one shared `Item` message | a copy nested in each response (`ItemsResponse.Items`, `MarkItemSearchingResponse.Item`, ...), same four fields and numbers |
| `statuses` | `repeated ItemStatus statuses = 1` | `StatusesList statuses = 1`, the list in its `items`; in JSON `{"items": [...]}` instead of `[...]` |
| `first`, `after`, `next` | `optional int32` / `optional string` | `google.protobuf.Int32Value` / `StringValue`: the same in JSON, different in binary |
| `AddItem`, `RemoveItem` | not in it | in it; the script's role gets `permission_denied` |
| Idempotency keys | none | optional `idempotency_key` on `AddItem`, `RemoveItem`, `MarkItemObtained` |
| Errors | a code only | a code and a detail message named after the error type |
| Unchanged | | method names, `ItemKind` and `ItemStatus` values, the item's four fields |

## Tests

```
npm install
npm test
```

`npm test` checks that the runtime packages' copies in `node_modules` are
current, type-checks, and runs every test. One embedded PostgreSQL 18
cluster runs per test run (data in `.data`, `TEMP` in `.tmp`) and is
stopped with `pg_ctl stop -m fast` at the end; each test file gets its own
database. The tests need Node 24 or later for `--test-global-setup`; the
service itself needs Node 22.18 or later (it runs its TypeScript with Node's
type stripping, no build step). The embedded PostgreSQL package is the
Windows one, as in the runtime's own packages.

Each database test starts the service with `startService` and the same
settings `npm start` builds, in test mode so that jwt-tenant-auth's local
issuer (plain http on loopback) can stand in for Auth0, and calls it
through the MCP SDK's client and connect-es clients (Connect JSON, Connect
binary, gRPC-Web). `test/db/main.db.test.ts` runs `src/main.ts` in its own
process, in production mode.

**The runtime packages** are installed as copies, not symlinks
(`install-links=true` in `.npmrc`), so every surface and the command runner
share one copy of `graphql`, and each one is listed directly in
`package.json` because the surfaces take the runtime as peer dependencies.
npm doesn't refresh a copy when only its files change: after rebuilding any
runtime package, run `npm run refresh-siblings`. `npm test` refuses to run
against stale copies.

## Setting up Auth0

[AUTH0-SETUP.md](AUTH0-SETUP.md) is the dashboard checklist, in order:
the API, the owner's login and sign-in from claude.ai and Claude Code, the
script's machine-to-machine credential, the two Actions, the token lifetime
and the machine token limit. `npm run check-auth0`
([scripts/check-auth0.mjs](scripts/check-auth0.mjs)) then checks the real
tokens and, with `SERVICE_URL`, that the running service accepts the owner's
and the script's and refuses a stranger's. It takes its inputs from
environment variables and never prints a token or secret.

## Not done, not verified

- **Never run against a real Auth0 tenant.** Tokens in the tests come from
  a local issuer using the same claim mapping. Whether Auth0 grants the two
  scopes, keeps the object-valued tenants claim, and gives the script's
  client credential the Action's claims is unverified (see
  auth0-membership-stub's README).
- **No deployment, and no deployment config.** Hosting is undecided;
  nothing here was run on Cloud Run or anywhere but one Windows machine,
  on loopback, on Node 26.
- No real chat client (claude.ai, the Claude app) or real script was run
  against it; only the SDK clients in the tests.
- No migration tracking, backups, health endpoint or metrics.
