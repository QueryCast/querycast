# Auth and sharing

## Sign-in is Better Auth

`QUERYCAST_AUTH` is `none` (one implicit user, the server binds to localhost) or `accounts`. With `accounts`, Better
Auth (`server/auth.ts`) runs every sign-in method under `/api/auth/*` and keeps an `HttpOnly`, `SameSite=Lax` session
cookie. QueryCast keeps everything after sign-in: workspaces, memberships, share links, grants and `authorise()`.

- **Our migrations own its tables.** `users` is both Better Auth's user table and ours; the `auth_*` tables are its own.
  We never run its migrator. `server/auth.test.ts` fails when its expected schema drifts from ours after an upgrade.
- **No sign-up.** Password accounts exist only through `querycast user add`, which prints a link where the owner sets
  the password (`querycast user reset-password` prints a new one, and using it ends that user's sessions). A
  password-only server needs no allow-list, because only the operator makes accounts.
- **Identity providers** (Google, Microsoft, any OIDC issuer) can create accounts, so a server with any of them refuses
  to start without an allow-list. A user is created only with an email the provider marks as verified, and a sign-in
  never links to an existing account with the same email by a different method (`account_not_linked`): otherwise
  whoever controls a provider account for that address takes over the QueryCast one. Provider tokens are not stored;
  Google data access is a separate credential ([06_google-credentials.md](06_google-credentials.md)).
- **Sign-in rate limits live in the database**, so they survive restarts. They key on the client address from
  `clientKey()`, which trusts the last entry of `QUERYCAST_CLIENT_IP_HEADER` (`X-Forwarded-For` by default) when
  `QUERYCAST_BASE_URL` is set: a server reached directly at that URL, with no proxy in front, lets clients choose their
  own key. A host with several proxies of its own can put one of them last, which spreads one client over several keys.
- **Sessions last 7 days and are never extended.** QueryCast never sees the provider again after sign-in, so a fixed
  lifetime is what ends access for someone turned off there. Over HTTPS the session cookie is `__Host-` prefixed, so
  another subdomain of the same site can't plant its own session in the browser.
- **The compiled binary reports `NODE_ENV=development`**, so every Better Auth default that depends on it (secure
  cookies, telemetry) is set explicitly.

Share link tokens travel in a request header, not a cookie, so a view link works inside a cross-origin iframe. Signed-in
editing does not, because the session cookie is `SameSite=Lax`.

Framing is opt-in twice: the operator lists the sites that may embed (`QUERYCAST_EMBED_ORIGINS`, off by default) and the
owner turns embedding on per view link. Only that link's **embed page** (`/e/<token>`) then sends those sites in
`frame-ancestors`; every other page, the link's own `/s/<token>` included, sends `frame-ancestors 'self'`, so the editor,
sign-in and anything a session can reach are never framed by another site. The header comes from the link's row on every
request, so turning embedding off, resetting or revoking takes effect on the next load. An edit link can't be embedded:
it opens the editor. The origins go into the header as they are, which is why settings accept nothing but an origin.

## Without sign-in

With `none`, whoever reaches the server can read and change every report, and any web page open in the same browser
reaches it too. So the server answers only requests addressed to `localhost`, an IP address or the base URL's host,
which refuses a page whose own domain was re-pointed at the machine (DNS rebinding), and it refuses writes whose `Origin`
is another site's.

The same reach is why `/mcp` needs an access token even here ([11_ai-connections.md](11_ai-connections.md)).

## Workspaces

Everything on the server belongs to a workspace. Tables looked up by workspace carry `workspace_id`; rows that hang off a
report (grants, live-source bindings and their cache) take the report's workspace, and users, Google credentials and
Saved database connections belong to a person across workspaces. A server with shared workspaces has one default workspace. Personal workspaces (hosted) give each user their own on
first sign-in.
A user reaches a workspace through a membership with a role (owner or editor).

## One authorisation function

`server/access.ts` decides what a **principal** (implicit user, signed-in user or share link) may do with a
resource. Every report, file and blob route asks it through `server/routes/guard.ts`, and `server/access.test.ts` fails for
a route that doesn't.

- A report the principal can't see answers exactly like a report that doesn't exist, so access never reveals that a report
  exists. A principal who can see it but not perform the action gets 403.
- A share link is a secret token, looked up by its SHA-256 hash. The token is stored too, so its owner can copy the link
  again: whoever can read the database can open every link. View links need no account, and reach the report, its
  images and its charts' results, never a data snapshot ([view links](03_data-sources.md#view-links)). Edit links require sign-in
  and create a **grant**: edit access to that one report and the bytes it and its saved versions reference (version
  previews need them, and restoring one would reference them again), nothing else in the workspace, and none of the
  owner's powers. Hashes alone open nothing: a grantee can't attach data another report uses
  ([blob store](04_server.md#blob-store)).
- A grant lets an account outside the allow-list sign in, but only while the edit link it came through is in force.
  Removing the person or revoking or resetting the link removes it.
- A report that was taken down, or whose owner is suspended, is **removed**: its links answer 410 `removed` and its grants
  stop working, but its rows stay so the operator can undo it. Only workspace members still see it. `server/abuse.ts`
  holds the check; share-link lookup, `authorise` and the shared-with-me list each apply it.

## Saved sources

A [saved source](03_data-sources.md#saved-sources) is opened and edited through the report routes, so `authorise()` decides
about it as about a report. What differs is whose it is (`reports.owner`, `reports.shared`).

- **Files and public Sheets are everyone's** in the workspace: nobody's access is being lent.
- **One that reads with a person's access** (a database, a private Sheet) is that person's until they share it. To anyone
  else in the workspace it doesn't exist. Shared, others can use it, rename it and change its settings, but only its owner
  can share or delete it.
- **Taking it back** stops it in the reports other people added it to, and not in those its owner added it to, even for the
  people who edit those: bringing it into a report is the owner's own choice to show it there. `linked_by` records whose
  choice it was.
- **A grant** reaches the data of its report and nothing of the saved source: not the list, not its page, and not a new
  file while another report uses it, since that would change reports the person can't see. They can refresh a file
  or a Sheet, as anyone looking at a report does: that reads the same data again. They can't refresh a live source another
  report uses, since that starts every report's charts over. What someone outside the workspace added stays in the report,
  also after they lose access.
- **Names are unique among everything a person sees**, so the name of one that everyone sees must be free in the whole
  workspace, private sources included.
- A view link still reads only what its report shows.

When someone leaves a workspace, what only they could use goes, and what reports still show becomes the workspace's. A
report that had lost it, because it stopped being shared, doesn't get it back.

Reading a file or a table takes long enough for a source to be shared, deleted or replaced meanwhile. So a change to one is
checked before the work and again with the workspace held, in the transaction that stores it (`changeSource()`).

**Knowing a hash opens nothing to a member either.** They read a data snapshot by its hash only while a report, or a saved
source they can use, has it (`readableBlobs()`). Otherwise deleted or unshared data would stay within reach of anyone who had
seen a report that used it. Importing an export has to work after the data was deleted, so registering such bytes takes proof
of having them: a hash of the report's id and the bytes.

## Deleting an account

With personal workspaces, deleting an account removes its workspace, reports, share links and grants. Its stored files go
at the next gc once they are old enough.
