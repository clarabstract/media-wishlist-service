# Auth0 setup

> **Status: written by Claude, an AI coding agent, unattended; not reviewed,
> and never run against a real Auth0 tenant.** Dashboard paths and Auth0's
> behaviour come from the Auth0 and Claude pages linked beside each step,
> read on 2026-12-03. Anything those pages didn't settle is marked
> **Unconfirmed**. `scripts/check-auth0.mjs` checks each step's result.

The order follows the plan: sign-in from claude.ai and Claude Code first,
then the script's credential, then the household and role in the tokens,
then the token limit and lifetime. Every value below is a placeholder
(`YOUR-TENANT`, `example.test`, all-zero IDs). Keep the real ones out of
this repository.

## What the service needs from a token

From [jwt-tenant-auth](../jwt-tenant-auth/README.md) and
[service-surfaces-host](../service-surfaces-host/README.md):

| | Must be |
| --- | --- |
| Signature | RS256 (or PS256, ES256, EdDSA), with a `kid`. HS256 is refused |
| `iss` | exactly `AUTH_ISSUER`, such as `https://YOUR-TENANT.eu.auth0.com/` (with the trailing slash) |
| `aud` | `<PUBLIC_BASE_URL>/mcp`, or a list containing it |
| `exp` | in the future, and **at most 86,400 s (24 h) ahead, with no clock tolerance** |
| `scope` | `media-wishlist:read` (to list) and `media-wishlist:write` (for every change) |
| `<namespace>user_id` | the internal user ID, 26 lowercase Crockford base32 characters |
| `<namespace>tenants` | `{ "<household id>": ["CHAT"] }` for the owner, `["SCRIPT"]` for the script |
| `<namespace>default_tenant` | the household ID |

The three namespaced claims come from the Action in
[auth0-membership-stub](../auth0-membership-stub/README.md). Anyone else who
signs in gets none of them and is refused with 401.

## 0. Before the dashboard

1. **Make three IDs** and keep them somewhere private (a password manager):
   the household, the owner's internal user ID and the script's internal
   user ID. From this folder, after `npm install`:

   ```powershell
   node --input-type=module -e "import('service-surfaces-host').then(m => console.log(m.newWireId(), m.newWireId(), m.newWireId()))"
   ```

   They print as `HOUSEHOLD_ID OWNER_USER_ID SCRIPT_USER_ID`, each like
   `01jdq8m2k4t9v6x3c5b7n0p2r5`. They become the IDs in the service's
   database, so don't regenerate them later.
2. **Pick the claim namespace**: an `https://` URL you control, ending in
   `/`, not an Auth0 domain, such as `https://claims.example.test/`. It
   doesn't have to resolve. This is both `AUTH_CLAIM_NAMESPACE` and the
   Action's `CLAIM_NAMESPACE`.
   ([Custom claims](https://auth0.com/docs/secure/tokens/json-web-tokens/create-custom-claims))
3. **Pick the service's public address** (`PUBLIC_BASE_URL`), such as
   `https://wishlist.example.test`: an https origin, no path. The audience
   is that plus `/mcp`: `https://wishlist.example.test/mcp`. Auth0 won't let
   you change an API's identifier later, so settle the address first.
   claude.ai reaches the service from Anthropic's servers, so the address
   must be reachable from the internet on port 443
   ([Add a connector by URL](https://claude.com/docs/connectors/custom/add-unlisted)).

## 1. The API (the token audience)

[API settings](https://auth0.com/docs/get-started/apis/api-settings)

1. Applications > APIs > **Create API**.
   - **Name:** `media-wishlist` (any label).
   - **Identifier:** `https://wishlist.example.test/mcp`, exactly
     `<PUBLIC_BASE_URL>/mcp`, no trailing slash. Can't be changed later.
   - **JSON Web Token (JWT) Signing Algorithm:** **RS256**. Can't be changed
     later; HS256 tokens are refused by the service.
2. On the API's **Settings** tab:
   - **Maximum Access Token Lifetime:** see [step 7](#7-token-lifetime-and-the-machine-token-limit)
     before saving; the recommendation is **86100**.
   - **JWT Profile:** leave **Auth0** (the claim checks were written
     against it; RFC 9068 should also work, unconfirmed).
   - **JSON Web Encryption:** off. The service can't read encrypted tokens.
   - **Allow Skipping User Consent:** on (skips the consent screen for your
     own first-party apps).
   - **Allow Offline Access:** on, so claude.ai and Claude Code get refresh
     tokens instead of making the owner sign in again every day.
   - **RBAC:** leave off. The service reads roles from the Action's claims,
     not from Auth0 permissions.
3. **Permissions** tab: add `media-wishlist:read` ("List wishlist items")
   and `media-wishlist:write` ("Change the wishlist").
4. **Settings** tab > **Application Access Policy**
   ([API access policies](https://auth0.com/docs/get-started/apis/api-access-policies-for-applications)):
   set **User-Delegated Access** to **Per-app authorization** and leave
   **Client Access** on **Per-app authorization** (the default for client
   credentials). Save. Step 3 and step 5 grant the two apps. (Per Auth0's
   page, the defaults are "All apps allowed" for user-delegated access and
   "Per-app authorization" for client access; with per-app authorization a
   client gets only the scopes it asks for, up to its grant.)

## 2. The owner's login

1. Authentication > Database (or Social): pick the one connection the owner
   signs in with. On a database connection, turn on **Disable Sign Ups**
   once the owner's user exists, so no one else can make an account. (A
   stranger's token is refused anyway; this just keeps the user list to
   one.)
2. User Management > Users > open the owner's user. Copy **user_id** from
   the top of the profile, such as `auth0|000000000000000000000000` or
   `google-oauth2|000000000000000000000`. This is the Action's
   `OWNER_AUTH0_USER_ID`. The email address is never matched.

## 3. Sign-in from claude.ai and Claude Code

### 3a. Tenant settings for MCP clients

Settings (left sidebar) > **Advanced** (top right) > Settings section
([Resource Parameter Compatibility Profile](https://auth0.com/ai/docs/mcp/guides/resource-param-compatibility-profile)):

1. Turn on **Resource Parameter Compatibility Profile**. MCP clients
   (claude.ai and Claude Code) name the API with the standard `resource`
   parameter; Auth0 uses only `audience` unless this is on. Without it the
   sign-in fails or the token isn't for this API
   ([Auth0's support article on the MCP audience error](https://support.auth0.com/center/s/article/mcp-audience-error-with-auth0)).
2. Turn on **Include Issuer in Authorization Responses** (listed beside it
   on the same page).
3. Leave **Dynamic Client Registration** off. Auth0 warns that with it on
   and no other protection, anyone on the internet can create applications
   in your tenant
   ([DCR for MCP](https://auth0.com/ai/docs/mcp/guides/registering-your-mcp-client-application/dynamic-client-registration)).
   The setup below registers one application by hand instead.

**Unconfirmed:** that the Post Login Action sees
`event.resource_server.identifier` when the API was named with `resource`
rather than `audience`. If it doesn't, the Action adds nothing and check (a)
fails on the missing `user_id`.

### 3b. The application Claude signs in with

1. Applications > Applications > **Create Application**, name `Claude`,
   type **Native**. A native app is a public client with no secret, which
   is how Claude's docs describe the client when the secret is left blank
   ([Authentication for connectors](https://claude.com/docs/connectors/building/authentication)).
2. **Settings** tab, **Allowed Callback URLs**, both on one line separated
   by a comma:

   ```
   https://claude.ai/api/mcp/auth_callback, http://localhost:33418/callback
   ```

   The first is claude.ai's (web, desktop and mobile). The second is for
   Claude Code and for getting a token by hand (step 6), on a fixed port:
   Claude Code otherwise picks a random port, and **unconfirmed:** whether
   Auth0 matches a loopback callback with any port. 33418 is arbitrary;
   any free port works if used everywhere below.
3. **Advanced Settings > Grant Types:** Authorization Code and Refresh
   Token on; everything else off.
4. **Refresh Token Rotation:** on. Claude's docs ask for rotation on public
   clients.
5. **Connections** tab: only the owner's connection from step 2.
6. Applications > APIs > `media-wishlist` > **Application Access** tab >
   `Claude` > **Edit** > **User-Delegated Access** > **Grant Access**, both
   scopes. Save.
7. Copy the app's **Client ID** (Settings tab). It is not a secret, but
   it's still not for this repository.

### 3c. claude.ai

The service must be running at `PUBLIC_BASE_URL` first: claude.ai finds
Auth0 through the service's 401 and its discovery document at
`/.well-known/oauth-protected-resource/mcp`.

1. claude.ai > [Connectors](https://claude.ai/customize/connectors) >
   **Add** > **Add custom connector**
   ([Add a connector by URL](https://claude.com/docs/connectors/custom/add-unlisted)).
2. URL: `https://wishlist.example.test/mcp`. Name: `Wishlist`.
3. Sign-in: **OAuth**. OAuth client: **Use your own OAuth client** (it may
   be under **Advanced settings**). Client ID: the `Claude` app's. Leave
   the secret blank. Don't keep a **Detected** CIMD or DCR choice: the
   tenant has neither switched on.
4. **Add**, then **Connect**, and sign in as the owner.
5. Ask Claude to list the wishlist. It should call the `items` tool.

Auth settings can't be edited after adding: to change them, remove the
connector and add it again. Claude refreshes tokens up to five minutes
before they expire and on a 401
([Authentication for connectors](https://claude.com/docs/connectors/building/authentication)).

### 3d. Claude Code

Either:

- **Use the claude.ai connector** (simplest): Claude Code lists claude.ai
  connectors on the same account by itself; run `/mcp` to see it
  ([Claude Code MCP docs](https://code.claude.com/docs/en/mcp)).
  **Unconfirmed:** that this holds on the owner's plan and settings.
- **Or add it to Claude Code directly**, with the same client ID, the
  fixed port and the two scopes pinned:

  ```powershell
  claude mcp add-json --scope user wishlist '{"type":"http","url":"https://wishlist.example.test/mcp","oauth":{"clientId":"CLAUDE-APP-CLIENT-ID","callbackPort":33418,"scopes":"media-wishlist:read media-wishlist:write"}}'
  ```

  Then run `/mcp` in a session (or `claude mcp login wishlist`) and sign
  in. Per the Claude Code docs, `--client-secret` is only for confidential
  clients, so it's left out here.

## 4. The script's credential

[Client credentials flow](https://auth0.com/docs/get-started/authentication-and-authorization-flow/client-credentials-flow/call-your-api-using-the-client-credentials-flow),
[client grants](https://auth0.com/docs/get-started/applications/application-access-to-apis-client-grants)

1. Applications > Applications > **Create Application**, name
   `wishlist-script`, type **Machine to Machine Applications**, authorize
   it for the `media-wishlist` API, and select both scopes.
2. If you skipped the scopes there: Applications > APIs > `media-wishlist`
   > **Application Access** > `wishlist-script` > **Edit** > **Client
   Access** > **Grant Access**, both scopes.
3. From the app's Settings tab: **Client ID** is `SCRIPT_CLIENT_ID` (also
   the Action's secret of that name); **Client Secret** is
   `SCRIPT_CLIENT_SECRET`, for the script's own settings only.

The script asks for a token like this, and **reuses it until it expires**
(within a minute or two of `exp`), never one per run or per call:

```
POST https://YOUR-TENANT.eu.auth0.com/oauth/token
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials&client_id=...&client_secret=...&audience=https://wishlist.example.test/mcp
```

The answer has `access_token` and `expires_in`. Auth0's support article
says each token request counts toward the tenant's machine-to-machine
quota, and recommends caching the token and refreshing it only near `exp`
([Reduce M2M token usage](https://support.auth0.com/center/s/article/reduce-m2m-token-usage-in-auth0-by-reusing-access-tokens)).
**Unconfirmed:** that leaving out `scope` gives every granted scope; the
check below shows what came back.

## 5. The two Actions (household and role in the tokens)

From [auth0-membership-stub](../auth0-membership-stub/README.md). The file
to paste is
[membership-stub.cjs](../auth0-membership-stub/membership-stub.cjs); the
same file serves both triggers.

1. Actions > Library > **Create Action** > **Build from scratch**. Name
   `membership-stub-login`, trigger **Login / Post Login**, runtime the
   newest Node offered (Node 22 per
   [Auth0's migration notes](https://auth0.com/docs/troubleshoot/product-lifecycle/deprecations-and-migrations/migrate-nodejs-22)).
   Replace the code with `membership-stub.cjs`.
2. Add these secrets (key icon), all seven, even the ones this trigger
   doesn't use:

   | Secret | Value |
   | --- | --- |
   | `CLAIM_NAMESPACE` | `https://claims.example.test/` (step 0) |
   | `SERVICE_AUDIENCE` | `https://wishlist.example.test/mcp` (the API identifier) |
   | `HOUSEHOLD_ID` | from step 0 |
   | `OWNER_AUTH0_USER_ID` | `auth0\|000000000000000000000000` (step 2) |
   | `OWNER_USER_ID` | from step 0 |
   | `SCRIPT_CLIENT_ID` | the `wishlist-script` client ID (step 4) |
   | `SCRIPT_USER_ID` | from step 0 |

3. **Deploy**. Then Actions > Flows (Triggers) > **Login**, drag
   `membership-stub-login` into the flow, **Apply**.
4. Create a second Action, `membership-stub-m2m`, trigger **Machine to
   Machine / Credentials Exchange**, same file, same seven secrets,
   **Deploy**, then Actions > Flows > **Machine to Machine**, drag it in,
   **Apply**.
5. Make sure no other Action in the Login or Machine to Machine flow writes
   the three namespaced claims: this Action never removes claims, so a
   stranger's token is clean only if nothing else adds them.

Docs: [Write your first Action](https://auth0.com/docs/customize/actions/write-your-first-action),
[Post Login event](https://auth0.com/docs/customize/actions/explore-triggers/signup-and-login-triggers/login-trigger/post-login-event-object),
[Credentials Exchange trigger](https://auth0.com/docs/customize/actions/explore-triggers/machine-to-machine-trigger).

**Unconfirmed** (from the stub's README): that Auth0 keeps the
object-valued `tenants` claim in the access token, and that
`event.client.client_id` in Credentials Exchange is the authenticated
client. Check (a) and (b) answer both.

## 6. Check the tokens

`scripts/check-auth0.mjs` (`npm run check-auth0`) reads everything from
environment variables, prints PASS/FAIL/WARN per check and each token's
lifetime (`exp - iat`), and never prints a token or the secret. It doesn't
verify signatures: the running service does that in check (d).

```powershell
$env:AUTH_ISSUER = 'https://YOUR-TENANT.eu.auth0.com/'
$env:AUTH_CLAIM_NAMESPACE = 'https://claims.example.test/'
$env:PUBLIC_BASE_URL = 'https://wishlist.example.test'
$env:HOUSEHOLD_ID = '...'              # optional: the household the tokens must name
$env:SCRIPT_CLIENT_ID = '...'
$env:SCRIPT_CLIENT_SECRET = '...'      # (b) fetches one token: one from the monthly quota per run
# $env:SCRIPT_TOKEN = '...'            # or reuse a script token you already have: no quota used
$env:CHAT_TOKEN = '...'                # (a) see below
$env:STRANGER_TOKEN = '...'            # (c) optional: same as CHAT_TOKEN, signed in as anyone else
$env:SERVICE_URL = 'https://wishlist.example.test'   # (d) optional: once the service runs
npm run check-auth0
```

| Check | Inputs | Passes when |
| --- | --- | --- |
| (a) owner | `CHAT_TOKEN` | RS256 with `kid`; issuer, audience, expiry; both scopes; `user_id`; the household with `CHAT`; default tenant is the household |
| (b) script | `SCRIPT_CLIENT_ID` + `SCRIPT_CLIENT_SECRET`, or `SCRIPT_TOKEN` | the same, with `SCRIPT` |
| (c) stranger | `STRANGER_TOKEN` | issuer, audience, expiry; no `user_id`, `tenants` or `default_tenant` |
| (d) service | `SERVICE_URL` and any of the above | owner and script tokens run the `items` tool on `/mcp` and `Items` on Connect; the stranger's gets 401 on both. Nothing is changed |

**Getting `CHAT_TOKEN` by hand.** claude.ai keeps its token to itself, so
sign in once in a browser with the `Claude` app, the way claude.ai does
(authorization code, PKCE, `resource` rather than `audience`). In
PowerShell 7, with your values:

```powershell
$domain   = 'https://YOUR-TENANT.eu.auth0.com'
$clientId = 'CLAUDE-APP-CLIENT-ID'
$redirect = 'http://localhost:33418/callback'
$resource = 'https://wishlist.example.test/mcp'
$b64url = { param($b) [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_') }
$bytes = [byte[]]::new(32); [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
$verifier  = & $b64url $bytes
$challenge = & $b64url ([Security.Cryptography.SHA256]::HashData([Text.Encoding]::ASCII.GetBytes($verifier)))
$e = [uri]::EscapeDataString
Start-Process "$domain/authorize?response_type=code&client_id=$clientId&redirect_uri=$(& $e $redirect)&resource=$(& $e $resource)&scope=$(& $e 'openid media-wishlist:read media-wishlist:write')&code_challenge=$challenge&code_challenge_method=S256"
# Sign in as the owner. The browser then fails to load localhost:33418: copy what follows code= in its address bar (up to any &).
$code = Read-Host 'code'
$env:CHAT_TOKEN = (Invoke-RestMethod -Method Post "$domain/oauth/token" -Body @{ grant_type = 'authorization_code'; client_id = $clientId; code_verifier = $verifier; code = $code; redirect_uri = $redirect; resource = $resource }).access_token
```

Do the same signed in as another user (a second test user, or another
social login) for `STRANGER_TOKEN`, if you want check (c). If the token
comes back opaque (check (a) says it doesn't have 3 parts), Auth0 ignored
`resource`: the compatibility profile in step 3a is off.

The tokens sit in this PowerShell session's environment only; close it
when done.

## 7. Token lifetime and the machine token limit

**Lifetime.** Auth0's default **Maximum Access Token Lifetime** for an API
is 86,400 s (24 h); the most it allows is 2,592,000 s (30 days)
([Update access token lifetime](https://auth0.com/docs/secure/tokens/access-tokens/update-access-token-lifetime)).
The service refuses a token whose `exp` is more than 86,400 s ahead of its
own clock, with no clock tolerance
(`jwt-tenant-auth/src/token-check.ts:155`). So with the default, if the
service's clock is even a second behind Auth0's, a fresh token is refused
until the clocks catch up (a second or two for a well-synced server; longer
if it drifts). **Recommendation: set it to 86100** (23 h 55 min), five
minutes inside the limit. Check (a) and (b) warn about anything within five
minutes of 24 h and fail anything over it. Applications > APIs >
`media-wishlist` > Settings > **Maximum Access Token Lifetime**; keep
**Implicit/Hybrid Flow Access Token Lifetime** at or below it.

**Machine token limit.** What was found, 2026-12-03:

- [Auth0's pricing page](https://auth0.com/pricing) lists
  "Machine-to-Machine Authentication" as **1,000 for Free and Essentials,
  5,000 for Professional and Enterprise**, but its feature table doesn't
  say per what period. The only "monthly" wording is on the M2M token
  add-on pricing.
- Auth0's docs on
  [fine-grained M2M token quotas](https://auth0.com/docs/fine-grained-m2m-token-quotas)
  (Early Access, hourly and daily per-app caps) call those "distinct from
  your tenant's overall monthly M2M token allotment", which confirms the
  allotment is monthly but gives no number.
- The [rate limit configurations](https://auth0.com/docs/troubleshoot/customer-support/operational-policies/rate-limit-policy/rate-limit-configurations)
  page has no M2M quota.
- **So "1,000 per month on the Free plan" is the pricing page's figure plus
  the docs' "monthly", put together; no single Auth0 page states it.** That
  the quota resets on the 1st, that tokens over it are refused until then,
  and where usage shows in the dashboard come only from community posts
  ([1000 monthly tokens](https://community.auth0.com/t/1000-monthly-tokens/195808),
  [what happens when M2M tokens are used up](https://community.auth0.com/t/what-happens-when-m2m-tokens-are-used-up/105079)),
  so treat them as unconfirmed.

What uses the quota here: only client credentials tokens (the script, and
each `check-auth0` run that fetches one). The owner's sign-ins don't. With
a lifetime of 86100 s and a script that reuses its token, one running copy
of the script needs about 31 tokens a month. A script that fetches a token
per run or per call can use 1,000 in a day, so reuse is the rule.

## 8. The service's settings

From `src/settings.ts`; all required, environment variables only.

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | the service's own Postgres login (see README, "One-time database setup") |
| `AUTH_ISSUER` | `https://YOUR-TENANT.eu.auth0.com/`: the tenant domain with `https://` and a trailing `/`, exactly as tokens' `iss` (check (a) shows it). With a custom domain, the custom domain, and Claude must sign in through it too |
| `AUTH_JWKS_URL` | `https://YOUR-TENANT.eu.auth0.com/.well-known/jwks.json` (same origin as the issuer) |
| `AUTH_CLAIM_NAMESPACE` | the Action's `CLAIM_NAMESPACE`, such as `https://claims.example.test/` |
| `PUBLIC_BASE_URL` | `https://wishlist.example.test`, the origin whose `/mcp` is the API identifier |
| `PORT` | the HTTP/1.1 port, such as `8080` |

The service advertises `AUTH_ISSUER` as the authorization server in its
discovery document, which is how claude.ai and Claude Code find Auth0.

## Also unconfirmed

- That Auth0's discovery document advertises what Claude's client needs
  (PKCE `S256` and so on); Claude's docs list the requirements, Auth0's
  pages read here don't say.
- Which Auth0 plans include the Resource Parameter Compatibility Profile,
  Actions on the Machine to Machine flow, and per-app API access policies:
  the pages read here don't say. The first two are required; without
  per-app policies, leave User-Delegated Access on "All apps allowed" (the
  Action still gives a household to the owner alone).
- Whether Auth0 shows a consent screen for the native app despite "Allow
  Skipping User Consent" (it may for `localhost` callbacks). If it does,
  accept it once.
