# Google credentials and server-side data access

Private Google Sheets the server keeps fresh and every live source run on a credential the server stores. This
page is the trust model for both, and for public sheets, which need none.

## One encrypted credential per user

- `server/google/credentials.ts` is the only module that encrypts or decrypts a stored Google refresh token. Tokens are
  sealed with AES-256-GCM, with the owner and Google subject as associated data, so a ciphertext copied to another row
  doesn't open. The decrypted token is lent to one callback and never leaves the module; access tokens live in memory
  only.
- The key comes from `QUERYCAST_CREDENTIALS_KEY` (the value or a file outside the data directory), never the database or
  backups. Changing it means users reconnect. There is no key rotation job.
- With `accounts`, each user has their own credential. With `none`, the one implicit user's is shared by everyone.
- **Emergency off switch:** rotate the Google OAuth client secret. Stolen refresh tokens stop working without it.
- Scopes are asked for incrementally. Sheets uses only `openid` and the per-file `drive.file` scope; a live source asks
  for its own scope only when someone connects one. The stored credential records which scopes it carries.

What leaks if the server is compromised: control of the running server, or a copy of the database plus the key, can read
and write every sheet users picked (`drive.file` has no read-only variant) and query what the live-source scope allows.
Not the rest of their Drive.

Saved database connections (`server/live/connections.ts`) are sealed with the same key, with the owner and connection id as
associated data. They hold a database password rather than a token, so there is no client secret to rotate: after a
leak, change the passwords of the database users people connected.

## Bindings: nothing the server acts on comes from report JSON

A binding row (`sheet_bindings`, `live_bindings`) links a data source to a credential or connection and the exact thing to
read: a file id and grid range, a project, dataset and table, or a schema and table. Anyone who can edit or import a report could change its JSON, so
the server never trusts ids from it. Only the credential's user changes what a binding points at; any editor changes its
data freshness. A binding hangs off the [saved source](03_data-sources.md#saved-sources) that keeps the data, or off the
report itself when its source isn't saved. Bindings never travel: import, export and Save a copy leave them behind, and the
copy gets each bound sheet's latest snapshot in its JSON instead, so it still opens. A duplicate uses the same saved
sources when the person duplicating may use them, and is a copy like any other for the rest. A public sheet is bound again when an
editor opens the copy, since that takes nobody's credential.

## Refresh on view

A bound sheet is one shared data snapshot with a data freshness setting. There is no background schedule:
when someone views a report after the snapshot expires, they get the current snapshot at once and the server refreshes it
in the background (`server/bindings/refresh.ts`).

- A refresh takes a conditional row lock and publishes in one transaction only if the lock still holds, the binding is
  unchanged, the credential is active and its user is still an editor.
- Every refresh goes through `server/bindings/refresh.ts`. Don't bypass its limits: the size cap is checked while
  streaming (never after buffering the whole response), only a few refreshes run at once per instance, Google's 429s
  are honoured, and "Refresh now" has a cooldown.
- Without a credentials key or a Google client secret, the connection is hidden: the author's browser reads a private
  sheet with a token of its own and sends the server the rows, again each time they choose **Refresh sheet**.

## Public sheets

A sheet anyone with the link can open, or one published to the web, is a binding with no credential
(`credential_user_id` is `public`), read by `server/google/publicSheet.ts` and refreshed like any other.

- **It can only ever read a Google Sheet.** The address is built from a checked id and tab number, never taken from the
  caller, and a redirect is followed only to Google's download hosts. Keep it that way: an editor chooses the sheet, so a
  looser reader would let them probe the network the server runs in.
- **It can't be used to flood Google.** Adding and refreshing are limited per person, and reads per server.
- Any editor may point it at another sheet, since no one's access is being lent.

## Google's rules we depend on

- The OAuth consent screen must be "In production" for refresh tokens to last more than 7 days.
- `drive.file` is non-sensitive. Live-source scopes such as `bigquery.readonly` are sensitive and need Google's OAuth
  verification for production use. Self-hosters verify their own client or use an Internal consent screen.
