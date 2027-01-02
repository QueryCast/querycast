# Self-hosting

QueryCast runs as one executable (or a Docker image) that serves the app and stores reports and data. This guide covers
running it, its settings, sign-in, private Google Sheets, storage, cleanup, backups, upgrading and troubleshooting.

## Quick start

### Docker

```sh
docker run --rm -p 127.0.0.1:8080:8080 -v querycast-data:/data -e QUERYCAST_AUTH=none ghcr.io/querycast/querycast
```

Open http://127.0.0.1:8080. This trial disables sign-in, so keep the port bound to loopback. The `querycast-data`
volume keeps reports between runs. For bind mounts, give UID 10001 write access to the data directory.

For a permanent installation, use Docker Compose, below. The image runs on Linux x64 and arm64.

### Docker Compose

Save this as `compose.yaml`:

```yaml
services:
  querycast:
    image: ghcr.io/querycast/querycast:latest
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      QUERYCAST_BASE_URL: http://localhost:8080
    volumes:
      - querycast-data:/data

volumes:
  querycast-data:
    name: querycast-data
```

Start it, then make your account. The second command prints a link where you choose a password:

```sh
docker compose up -d
docker compose exec querycast querycast user add you@example.com
```

Open http://localhost:8080 and sign in. Before other people use it, put it [behind a proxy](#behind-a-proxy) with HTTPS
and set `QUERYCAST_BASE_URL` to the address they open, such as `https://reports.example.com`. To choose when you
upgrade, replace `latest` with a version tag from the
[releases page](https://github.com/querycast/querycast/releases). See [Signing in](#signing-in) for other ways to sign
in, and set up [backups](#backups-and-restoring).

### Executable

Download the executable for your platform and `SHA256SUMS` from the
[latest release](https://github.com/querycast/querycast/releases/latest). Compare the digest for your file with its
entry using `sha256sum` on Linux, `shasum -a 256` on macOS or `Get-FileHash` in PowerShell. These checksums detect
corruption but do not authenticate the publisher. On Linux or macOS, make it executable, then run it, using the name of the file you
downloaded:

```sh
chmod +x querycast-linux-x64
./querycast-linux-x64
```

Open http://127.0.0.1:8080. Without settings, the executable listens only on this machine, has no sign-in and keeps
its data in `./querycast-data`.

### From source

Install Bun and Node.js 26, then run the following in a POSIX shell.

```sh
bun install --frozen-lockfile
bun run build
bun run server --data-dir "$(mktemp -d)"
```

This starts a temporary SQLite library without sign-in. To build the Docker image yourself, compile the Linux
executable into the repository root first (on arm64, use `arm64` in place of `x64`):

```sh
scripts/build-release.sh bun-linux-x64 querycast-linux-x64
docker build -t querycast:local .
```

## Running the server

Run `querycast --help` for current options. Flags take precedence over environment variables.

| Flag | Environment | Default |
| --- | --- | --- |
| `--host` | `QUERYCAST_HOST` | `127.0.0.1` (or `0.0.0.0` with `accounts`) |
| `--port` | `QUERYCAST_PORT` (or `PORT`) | `8080` |
| `--data-dir` | `QUERYCAST_DATA_DIR` | `./querycast-data` |
| `--database-url` | `QUERYCAST_DATABASE_URL` (or `DATABASE_URL`) | SQLite in data directory |
| `--auth` | `QUERYCAST_AUTH` | `none` for the executable (no sign-in, localhost only), `accounts` in Docker; `accounts` turns on sign-in (see [Signing in](#signing-in)) |
| `--base-url` | `QUERYCAST_BASE_URL` | unset (required with `accounts`: the address people open, such as `https://reports.example.com`; signed upload and download links use it) |
| `--client-ip-header` | `QUERYCAST_CLIENT_IP_HEADER` | `X-Forwarded-For` (the header your reverse proxy puts each client's address in; see [Behind a proxy](#behind-a-proxy)) |
| `--auth-secret` | `QUERYCAST_AUTH_SECRET` | generated and kept in the data directory (signs sessions; at least 32 characters; set it to keep people signed in when the data directory changes) |
| `--password-sign-in` | `QUERYCAST_PASSWORD_SIGN_IN` | `true` (email and password accounts made with `querycast user add`) |
| `--google-sign-in` | `QUERYCAST_GOOGLE_SIGN_IN` | `false` (sign in with Google; uses the Google client ID and secret below) |
| `--microsoft-client-id` | `QUERYCAST_MICROSOFT_CLIENT_ID` | unset (sign in with Microsoft) |
| `--microsoft-client-secret` | `QUERYCAST_MICROSOFT_CLIENT_SECRET` | unset (required with `--microsoft-client-id`) |
| `--microsoft-tenant` | `QUERYCAST_MICROSOFT_TENANT` | `common` (any Microsoft account; set your tenant ID to allow only your organisation) |
| `--max-snapshot-mb` | `QUERYCAST_MAX_SNAPSHOT_MB` | `500` (what a file's data takes once stored, usually much less than the file; a file over 4 times this is refused unread) |
| `--max-refresh-mb` | `QUERYCAST_MAX_REFRESH_MB` | `50` (a Google Sheet is refused when Google's answer runs over this size) |
| `--query-memory-mb` | `QUERYCAST_QUERY_MEMORY_MB` | `1024` (memory for answering queries on files and sheets; adding a file or preparing its data briefly takes up to one and a half times as much again) |
| `--query-cache-mb` | `QUERYCAST_QUERY_CACHE_MB` | `5120` (disk in the data dir for prepared copies of that data, rebuilt when needed) |
| `--max-share-links` | `QUERYCAST_MAX_SHARE_LINKS` | `20` (maximum number of share links per report) |
| `--bigquery-view-link-per-min` | `QUERYCAST_BIGQUERY_VIEW_LINK_PER_MIN` | `120` (maximum uncached BigQuery queries per minute per viewer: a view link, or a signed-in viewer who can't edit) |
| `--bigquery-view-link-per-hour` | `QUERYCAST_BIGQUERY_VIEW_LINK_PER_HOUR` | `600` (maximum uncached BigQuery queries per hour per viewer) |
| `--bigquery-binding-per-min` | `QUERYCAST_BIGQUERY_BINDING_PER_MIN` | `240` (maximum uncached BigQuery queries per minute per BigQuery binding) |
| `--bigquery-binding-per-hour` | `QUERYCAST_BIGQUERY_BINDING_PER_HOUR` | `2000` (maximum uncached BigQuery queries per hour per BigQuery binding) |
| `--bigquery-binding-max-inflight` | `QUERYCAST_BIGQUERY_BINDING_MAX_INFLIGHT` | `16` (maximum concurrent in-flight BigQuery queries per binding; a caller waits up to 8 s for a free slot) |
| `--bigquery-view-link-max-inflight` | `QUERYCAST_BIGQUERY_VIEW_LINK_MAX_INFLIGHT` | half the binding's cap, `8` (maximum concurrent in-flight BigQuery queries one viewer may hold on one binding) |
| `--google-client-id` | `QUERYCAST_GOOGLE_CLIENT_ID` | unset (private sheets hidden) |
| `--google-api-key` | `QUERYCAST_GOOGLE_API_KEY` | unset |
| `--google-client-secret` | `QUERYCAST_GOOGLE_CLIENT_SECRET` | unset (server refresh of private sheets off; see below) |
| `--credentials-key` | `QUERYCAST_CREDENTIALS_KEY` | unset (server refresh of private sheets, and PostgreSQL, ClickHouse, MySQL and Snowflake sources, off; 32 bytes as base64 or hex, or the path of a file outside the data dir holding them) |
| `--private-networks` | `QUERYCAST_PRIVATE_NETWORKS` | `deny` with `--workspaces personal`, otherwise `allow` (whether data sources such as PostgreSQL may connect to loopback and private network addresses; see [PostgreSQL sources](#postgresql-sources). The variable's earlier name, `QUERYCAST_POSTGRES_PRIVATE_NETWORKS`, still works) |
| `--oidc-issuer` | `QUERYCAST_OIDC_ISSUER` | unset (sign in with any OpenID Connect provider; exactly as the provider's tokens name it) |
| `--oidc-client-id` | `QUERYCAST_OIDC_CLIENT_ID` | unset (required with `--oidc-issuer`) |
| `--oidc-client-secret` | `QUERYCAST_OIDC_CLIENT_SECRET` | unset (leave unset for a public client) |
| `--allowed-emails` | `QUERYCAST_ALLOWED_EMAILS` | unset (comma-separated verified emails that may sign in) |
| `--allowed-domains` | `QUERYCAST_ALLOWED_DOMAINS` | unset (comma-separated domains whose verified emails may sign in; `*` lets in any verified email) |
| `--workspaces` | `QUERYCAST_WORKSPACES` | `shared` (everyone allowed edits one workspace); `personal` gives each account a workspace of their own (hosted) |
| `--abuse-email` | `QUERYCAST_ABUSE_EMAIL` | unset (no "Report abuse" link; see [Handling abuse](#handling-abuse)) |
| `--embed-origins` | `QUERYCAST_EMBED_ORIGINS` | unset (embedding off; comma-separated sites that may embed view links whose owner allowed it, or `*` for any site; see [Embedding view links](#embedding-view-links)) |
| `--blob-store` | `QUERYCAST_BLOB_STORE` | `local` (the `blobs/` folder in the data directory); `s3` stores data snapshots and images in an S3-compatible bucket (see [Storing files in a bucket](#storing-files-in-a-bucket-minio-s3-r2)) |
| `--s3-endpoint` | `QUERYCAST_S3_ENDPOINT` | unset (required with `s3`; the bucket's S3 API address, which browsers must reach too) |
| `--s3-region` | `QUERYCAST_S3_REGION` | `us-east-1` (`auto` on R2) |
| `--s3-bucket` | `QUERYCAST_S3_BUCKET` | unset (required with `s3`; a bucket of QueryCast's own) |
| `--s3-access-key-id` | `QUERYCAST_S3_ACCESS_KEY_ID` | unset (required with `s3`) |
| `--s3-secret-access-key` | `QUERYCAST_S3_SECRET_ACCESS_KEY` | unset (this or the file below is required with `s3`) |
| `--s3-secret-access-key-file` | `QUERYCAST_S3_SECRET_ACCESS_KEY_FILE` | unset (the path of a file holding the secret, such as a Docker or Kubernetes secret) |
| `--log-level` | `QUERYCAST_LOG_LEVEL` | `info` |

Configure authentication before exposing it to other users; without authentication, anyone who can reach it can modify reports. Without sign-in, the server answers only at `localhost` or an IP address, so other websites can't reach it through your browser; to open it at a name such as `http://nas.local:8080`, set `QUERYCAST_BASE_URL` to that address. A proxy in front of it must pass that name through in the `Host` header (on nginx, `proxy_set_header Host $host;`).

### Signing in

With `QUERYCAST_AUTH=accounts`, people sign in before they see the library. Set `QUERYCAST_BASE_URL` to the address they open, and serve it over **HTTPS** (for example behind a reverse proxy such as Caddy, below): sessions are cookies, and on `https://` they are marked secure.

#### Email and password accounts

Password sign-in is on by default, and nobody can sign up: you make each account on the server.

```bash
querycast user add ada@example.com --name "Ada Lovelace"
querycast user reset-password ada@example.com
querycast user remove ada@example.com
```

Run them with the same settings (`--data-dir` or `QUERYCAST_DATABASE_URL`, `QUERYCAST_BASE_URL`) as the server. `add` and `reset-password` print a link to send to the person, where they choose their password. A new account's link lasts 7 days and a reset link 24 hours; resetting a password signs that person out everywhere. `user remove` deletes an account however it signs in, including one made through a provider, and signs it out at once. With personal workspaces, its workspace and reports go too; with a shared workspace, the reports stay, but Google Sheets the person connected stop refreshing and live sources they connected stop working, until someone reconnects them. While a provider is on and the allow-list still admits their address, they can sign straight back in, so take them off the list too. More than five attempts a minute from one address are refused. Turn passwords off with `QUERYCAST_PASSWORD_SIGN_IN=false`.

#### Signing in with Google, Microsoft or another provider

Each provider you configure adds a button to the sign-in page. Its redirect URI is `https://<your server>/api/auth/callback/<provider>`, where `<provider>` is `google`, `microsoft` or `oidc`.

- **Google**: use the OAuth client from [Private Google Sheets](#private-google-sheets), with its client secret in `QUERYCAST_GOOGLE_CLIENT_SECRET`. Add the redirect URI and set `QUERYCAST_GOOGLE_SIGN_IN=true`. Signing in asks only for the person's name and email; connecting Google Sheets stays a separate step.
- **Microsoft**: register an app in Microsoft Entra ID as a **Web** platform with the redirect URI, make a client secret, and set `QUERYCAST_MICROSOFT_CLIENT_ID` and `QUERYCAST_MICROSOFT_CLIENT_SECRET`. Under **Token configuration**, add the optional claims `email` and `verified_primary_email`: QueryCast refuses a Microsoft sign-in whose email it cannot see is verified.
- **Any OpenID Connect provider** (Keycloak, Authentik, Okta, ...): register a client using the authorization code flow and the scopes `openid email profile`, then set `QUERYCAST_OIDC_ISSUER` and `QUERYCAST_OIDC_CLIENT_ID`, plus `QUERYCAST_OIDC_CLIENT_SECRET` for a confidential client. The provider must send `email_verified: true` in the ID token; some leave it out or send `false` by default, and then every sign-in is refused.

A provider lets in anyone with an account there, so the server refuses to start with a provider and no allow-list. Say who may sign in with `QUERYCAST_ALLOWED_EMAILS` (for example `ada@example.com,grace@example.com`) and/or `QUERYCAST_ALLOWED_DOMAINS` (for example `example.com`). Only addresses the provider marks as verified count. To let anyone with a verified email sign in, say so with `QUERYCAST_ALLOWED_DOMAINS=*`. With passwords only, the allow-list is optional, since only you make accounts. Removing the allow-list later lets in every account the server already has, including people who signed in through a provider but were refused, and people who joined through an edit link.

Each person signs in one way. Someone who has a password account and then tries Google with the same email is refused, so a provider account can never take over an existing one.

Everyone allowed in is an editor of the server's reports. Removing an address from the list (and restarting) locks it out at once.

A sign-in lasts 7 days and is never extended, so everyone signs in again each week. Turning someone off at your identity provider doesn't sign them out of QueryCast until then: when someone leaves, turn them off at the provider and run `querycast user remove` with their email.

#### Personal workspaces (hosted)

With `QUERYCAST_WORKSPACES=personal`, each person's first sign-in creates a workspace of their own instead: their library shows only their reports, and the files they upload are stored under their workspace, so nobody can open or download anything of anyone else's. There are no invites or team workspaces. Hosted servers usually turn passwords off and offer Google and Microsoft; open sign-up for anyone with a verified email is `QUERYCAST_ALLOWED_DOMAINS=*`. People can delete their account from the account menu in the library, which removes their workspace, reports, share links and grants; their stored files go at the next gc once they are 7 days old.

#### Handling abuse

Set `QUERYCAST_ABUSE_EMAIL` and every view link shows a "Report abuse" link that starts an email to that address with the report's link in it. An embedded report shows it on the full report, which its bar opens. To act on a report:

- `querycast report takedown <report id or share link>` takes one report down. Its view links show "This report has been removed", and people it was shared with lose it. Its owner still sees it, marked as taken down, and can't make new links for it. `querycast report restore` undoes it.
- `querycast user suspend <email>` signs the person out and stops them signing in. With personal workspaces it also takes down all of their reports the same way; in a shared workspace, take reports down one by one. `querycast user unsuspend <email>` undoes it.

Neither deletes anything. To delete an account and everything in its workspace, use `querycast user remove`.

Release binaries are unsigned. If you prefer to build from source, follow the [quick start](#from-source).
The server serves license information at `/LICENSE.txt` and `/third-party-licenses.txt`. Official binaries
also include Bun runtime notices and relinking instructions at `/bun-notices.txt`.

### Behind a proxy

For a TLS reverse proxy, point Caddy at the locally bound server:

```caddy
reports.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

Bind the server to the proxy's side only (`QUERYCAST_HOST=127.0.0.1` when the proxy runs on the same machine). The server trusts the `X-Forwarded-For` the proxy adds for sign-in rate limits, so anyone who can reach it directly can set their own and skip them.

It uses the last address in that header. Some hosts, such as Railway, put their own proxy's address last, so the limits stop working. Set `QUERYCAST_CLIENT_IP_HEADER` to the header your host documents for the client's address, such as `X-Real-IP`. Name only a header the host always sets itself: if clients can send their own, they can skip the limits.

### Embedding view links

A report's owner can let a view link be embedded in other websites, such as an intranet or a wiki (see [Sharing](sharing.md#embedding-a-report)). Embedding is off until you list the sites that may do it, with sign-in on:

```bash
QUERYCAST_EMBED_ORIGINS=https://intranet.example.com,https://*.example.org
```

Each entry is an origin: `https://` or `http://`, a host (`*.` allows every subdomain) and an optional port, with no path. `*` lets any site embed them. Only the embed page of a view link whose owner turned embedding on may be framed by these sites; every other page, including the editor, sign-in and the link's own full view, may be framed only by QueryCast itself. After you remove a site and restart, embeds there stop the next time their page loads. A proxy in front of the server must not add its own `X-Frame-Options` or `Content-Security-Policy` header, or embeds stop loading.

The list says where reports may appear, not who can see them: anyone who can see a page with an embed can read the link from it and open the report.

### Private Google Sheets

Public and published Google Sheets work out of the box with no configuration. To let report authors sign in with Google and pick private spreadsheets, configure a Google Cloud project and give its client ID and API key to the server:

1. **Enable APIs** in Google Cloud Console:
   - **Google Sheets API** (lists a picked sheet's tabs and reads the chosen tab and range)
   - **Google Picker API** (file picker dialog)
2. **Configure the OAuth consent screen**:
   - Add only the non-sensitive per-file scope `https://www.googleapis.com/auth/drive.file`. QueryCast never requests broad read access to Drive.
3. **Create an OAuth 2.0 Web Client ID**:
   - Add your QueryCast origin(s) (for example `http://localhost:5173`, `https://reports.example.com`) under **Authorized JavaScript origins**. Sign-in in the browser needs no client secret; only [server-side refresh](#keeping-private-sheets-up-to-date-on-the-server) uses one.
4. **Create a Picker API key**:
   - Restrict the key to your HTTP referrer(s) and to the **Google Picker API**. The server serves this key to every browser that opens it (`/api/config` is public, it is how the page learns it), so the restriction is what protects it: browser keys are public by design, an unrestricted one is not safe.
5. **Supply the client ID and API key**: set `QUERYCAST_GOOGLE_CLIENT_ID` and `QUERYCAST_GOOGLE_API_KEY` (or `--google-client-id` / `--google-api-key`). The server exposes them via `/api/config`; when unset, the private sheets option is hidden.

#### Behaviour notes

- **Cached opening & token expiry**: Access tokens live in memory only (~1 hour) and are never saved in exported reports. When a report reopens, QueryCast opens the data snapshot on the server; if the token has expired, refreshing asks the user to sign in again.
- **Refresh on the server**: private sheets can stay up to date for everyone. See [Keeping private sheets up to date on the server](#keeping-private-sheets-up-to-date-on-the-server).

### Keeping private sheets up to date on the server

By default a private Google Sheet refreshes only when an editor chooses **Refresh sheet** and signs in with Google. To let the server read sheets with the author's Google account, so they can stay up to date for everyone, connect Google on the server:

1. Set up [private Google Sheets](#private-google-sheets) as above.
2. In the OAuth client, copy the **client secret** and set `QUERYCAST_GOOGLE_CLIENT_SECRET`. The server exchanges sign-in codes and refreshes tokens with it; it never reaches the browser.
3. Make a credentials key and set `QUERYCAST_CREDENTIALS_KEY`, either to the key itself or to the path of a file holding it:

   ```bash
   openssl rand -base64 32 > /etc/querycast/credentials-key && chmod 600 /etc/querycast/credentials-key
   QUERYCAST_CREDENTIALS_KEY=/etc/querycast/credentials-key
   ```

   The key encrypts the Google tokens the server stores (AES-256-GCM). Keep it **outside the data dir** (the server refuses a key file inside it) and out of your backups: a backup of the database is only useful to someone who also has the key. Losing or changing the key means everyone connects Google again.
4. Publish the OAuth consent screen (**In production**). While it is in **Testing**, Google expires stored tokens after 7 days and everyone has to reconnect. Google Workspace organisations can use an **Internal** consent screen instead.

Then each author opens **Google connection** in the library (in the account menu with `accounts`, in the header otherwise) and connects their Google account once. QueryCast asks only for `openid` and the per-file `drive.file` scope, so the server can read only sheets the author picked, never the rest of their Drive. With `accounts`, only the person whose Google account is connected to a source can change its sheet, tab, or range. With `none` there are no user accounts: everyone shares one Google connection and can rebind a sheet to another file, tab, or range.

With no client secret or no credentials key, the Google connection is hidden and private sheets refresh only by hand; the server warns at startup when only some of these settings are set.

**Emergency off switch**: if the database and key may have leaked, rotate the client secret in Google Cloud Console (and update `QUERYCAST_GOOGLE_CLIENT_SECRET`). Stored tokens stop working without the old secret; everyone reconnects.

### PostgreSQL sources

With a credentials key set (step 3 above; no Google setup needed), editors can add a PostgreSQL table or view as a live source: **PostgreSQL** in an empty report or under **Add data** in the Data panel, then a host, database, user and password, or a connection URL. Charts and controls query the database through the server, behind the same result cache and rate limits as BigQuery (`QUERYCAST_BIGQUERY_*` apply to every live source). QueryCast needs PostgreSQL 16 or later.

- **Use a read-only role** that can read only what reports should show: every viewer of a report sees what that role can read in the table. QueryCast itself runs each query read-only, with a 60-second timeout and at most 10,000 rows back, and never runs SQL you type.
- **The connection stays on the server.** Its password is encrypted with the credentials key, it belongs to the editor who added it, and viewers never see it. Only that editor can change the table a source uses or switch it to Live; a co-editor can reconnect the source with their own connection once that editor can no longer edit the report.
- **SSL**: `verify-full` (the default) encrypts and checks the certificate and host name, `require` encrypts without checking it, and `disable` sends everything, password included, in the clear. The certificate must come from a public certificate authority, unless the editor adds a CA certificate (PEM, one or several, up to 256 KB) to the connection: then only that one is trusted. It is encrypted with the rest of the connection, and there is no server-wide setting for it.
- **Network**: allow connections from the QueryCast server to the database. `QUERYCAST_PRIVATE_NETWORKS=deny` (the default with personal workspaces) refuses loopback and private addresses, so people who sign up on a hosted server can't use the connection form to probe the network QueryCast runs in. Link-local and cloud metadata addresses are always refused.

### ClickHouse sources

A credentials key alone also lets editors add a ClickHouse table or view: **ClickHouse** under **Add data**, then the URL of the server's HTTP interface, a database, user and password. QueryCast needs ClickHouse 26.3 or later. What is said above about the connection, the network, and the limits of 60 seconds and 10,000 rows applies here too.

- **Use a read-only user** with `SELECT` on what reports should show:

  ```sql
  CREATE USER report_reader IDENTIFIED BY '...' SETTINGS readonly = 2;
  GRANT SELECT ON analytics.* TO report_reader;
  ```

  Don't use `readonly = 1`: it refuses every setting QueryCast sends, among them its own time limit. A constraint that keeps the user from changing one of them has the same effect, and the message names the setting.
- **Encryption**: `https://` checks the certificate against the public certificate authorities. `http://` sends everything, password included, in the clear. A server with its own certificate authority works when `NODE_EXTRA_CA_CERTS` names its certificate file.
- **Redirects are not followed**, so enter the address that answers.

### MySQL sources

MySQL works the same way, with the same credentials key, SSL modes, network rules and limits, but without the option to add a CA certificate. It needs MySQL 8.0.19 or later; MariaDB and older versions are refused.

- **Use a read-only user**, for example `CREATE USER 'reports'@'%' IDENTIFIED BY '…'` and `GRANT SELECT ON sales.* TO 'reports'@'%'`. It can pick tables from every database it may read, not only the one it connects to.
- **A stopped query is stopped in MySQL too.** QueryCast opens a second connection as the same user for `KILL QUERY`, which needs no extra privilege. QueryCast runs up to 5 queries at a time on a saved connection, so allow the user a few more connections than that.

### Snowflake sources

With a credentials key set (step 3 above; no Google setup needed), editors can add a Snowflake table or view as a live source. The server signs in with a key pair, so give QueryCast a user of its own, with a role that reads only what reports should show, and a warehouse that can't run up a bill:

```bash
openssl genrsa 2048 | openssl pkcs8 -topk8 -inform PEM -out querycast_key.p8 -nocrypt   # paste this file into QueryCast
openssl rsa -in querycast_key.p8 -pubout -out querycast_key.pub                       # this one goes in the SQL below
```

```sql
USE ROLE ACCOUNTADMIN;

CREATE WAREHOUSE querycast_wh WAREHOUSE_SIZE = XSMALL AUTO_SUSPEND = 60 AUTO_RESUME = TRUE INITIALLY_SUSPENDED = TRUE;
CREATE RESOURCE MONITOR querycast_limit WITH CREDIT_QUOTA = 10 FREQUENCY = MONTHLY START_TIMESTAMP = IMMEDIATELY
  TRIGGERS ON 90 PERCENT DO SUSPEND ON 100 PERCENT DO SUSPEND_IMMEDIATE;
ALTER WAREHOUSE querycast_wh SET RESOURCE_MONITOR = querycast_limit;

CREATE ROLE querycast_reader;
GRANT USAGE ON WAREHOUSE querycast_wh TO ROLE querycast_reader;
GRANT USAGE ON DATABASE analytics TO ROLE querycast_reader;
GRANT USAGE ON SCHEMA analytics.reporting TO ROLE querycast_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA analytics.reporting TO ROLE querycast_reader;
GRANT SELECT ON ALL VIEWS IN SCHEMA analytics.reporting TO ROLE querycast_reader;

CREATE USER querycast TYPE = SERVICE DEFAULT_ROLE = querycast_reader DEFAULT_WAREHOUSE = querycast_wh
  RSA_PUBLIC_KEY = '<querycast_key.pub without its BEGIN and END lines>';
GRANT ROLE querycast_reader TO USER querycast;
```

- **Cost.** A warehouse bills while it runs, and for at least a minute each time it starts. The one above suspends after a minute without queries and stops for the month at 10 credits; charts then show an error until the limit is raised or the month ends. Queries are cancelled after 60 seconds.
- **The connection stays on the server.** Its key is encrypted with the credentials key, it belongs to the editor who added it, and viewers never see it. To cut QueryCast off, run `ALTER USER querycast UNSET RSA_PUBLIC_KEY`.
- **Network.** The server connects over HTTPS to the account's own address under `snowflakecomputing.com` and nowhere else. If the account has a network policy, it must allow the server's address.

### Storing files in a bucket (MinIO, S3, R2)

By default, data snapshots and images live in the `blobs/` folder in the data directory. To keep them in an S3-compatible bucket instead (MinIO, AWS S3, Cloudflare R2), set `QUERYCAST_BLOB_STORE=s3` and the bucket settings:

```bash
QUERYCAST_BLOB_STORE=s3
QUERYCAST_S3_ENDPOINT=https://minio.example.com      # the bucket's S3 API address
QUERYCAST_S3_REGION=us-east-1                        # auto on R2
QUERYCAST_S3_BUCKET=querycast-blobs
QUERYCAST_S3_ACCESS_KEY_ID=...
QUERYCAST_S3_SECRET_ACCESS_KEY=...                   # or QUERYCAST_S3_SECRET_ACCESS_KEY_FILE=/run/secrets/s3-secret
```

Browsers move images and exported data **straight to and from the bucket** through short-lived signed links. A data file you add goes to the server, which reads it and stores the result. So:

- **Browsers must reach the endpoint.** Use the bucket's public address (not a Docker-internal hostname), and `https://` when QueryCast itself is served over HTTPS, or browsers block the requests as mixed content.
- **The bucket needs CORS rules** that let your QueryCast origin `PUT` and `GET` with the `x-amz-checksum-sha256` header (see below).
- **Give QueryCast a bucket of its own.** Files are stored as `<workspace id>/<sha256>`, and gc deletes unused files in the bucket.
- **The key needs to read, write, list and delete objects** in the bucket (on AWS: `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:ListBucket`). Without list permission, a missing file answers 403 instead of 404.

The server checks the bucket when it starts and stops with the bucket's own reason if it cannot reach it or the key is refused. Missing or contradictory settings (for example `QUERYCAST_S3_BUCKET` without `QUERYCAST_BLOB_STORE=s3`, or the secret both directly and as a file) stop startup with a message naming them. `querycast job gc`, `querycast backup` and `querycast restore` use the bucket too, so give them the same settings.

**CORS rules.** Replace the origin with the address people open QueryCast at. For AWS S3 (`aws s3api put-bucket-cors --bucket querycast-blobs --cors-configuration file://cors.json`):

```json
{
  "CORSRules": [
    {
      "AllowedOrigins": ["https://reports.example.com"],
      "AllowedMethods": ["GET", "PUT"],
      "AllowedHeaders": ["content-type", "x-amz-checksum-sha256"],
      "MaxAgeSeconds": 3600
    }
  ]
}
```

On **Cloudflare R2**, paste the inner rule list (`[{ "AllowedOrigins": [...], ... }]`) into the bucket's **Settings → CORS policy**. The endpoint is `https://<account id>.r2.cloudflarestorage.com`, the region `auto`, and the key an R2 API token with **Object Read & Write** on the bucket.

**MinIO** has no per-bucket CORS rules: it allows every origin by default. To limit it to QueryCast, start MinIO with `MINIO_API_CORS_ALLOW_ORIGIN=https://reports.example.com`. Create the bucket with `mc mb` (or any S3 client), and use a MinIO user limited to that bucket rather than the root user:

```bash
mc alias set local https://minio.example.com ROOT_USER ROOT_PASSWORD
mc mb local/querycast-blobs
```

**Switching an existing server** to a bucket does not move its files: copy the `blobs/` folder's contents into the bucket first (the layout is the same), for example `aws s3 cp --recursive ./querycast-data/blobs s3://querycast-blobs/` or `mc mirror ./querycast-data/blobs local/querycast-blobs`.

How uploads are checked: each signed upload link is for exactly one file size and its SHA-256, so the bucket refuses a different file or a larger one and stores nothing.

### Cleaning up stored files (gc)

Data snapshots and images are stored once per distinct file. When a report is deleted, or a snapshot or image is replaced, the old file stays stored (on disk or in the bucket) until nothing uses it: no report, no saved version of a report, no current image. Garbage collection deletes such files once they are also more than 7 days old. It also thins each report's version history: every version from the last 30 days stays, and older ones keep only the last version of each day. A report keeps at most 50 versions and about 10 MB of them: past that, the newest 20 and then the last version of each day are kept first. One server per database runs garbage collection in the background about once a day. You can also run it immediately with this command.

```bash
querycast job gc
```

Use the same `--data-dir` / `--database-url` (or environment variables) as the server. It is safe to run while the server is up.

### Backups and restoring

Take a consistent backup while the server is running:

```bash
querycast backup /path/to/backup
```

Give it the same settings as the server (`--data-dir`, `QUERYCAST_DATABASE_URL`, the bucket settings). It writes the database to `querycast.db` and every stored file to `blobs/` in `/path/to/backup`, then exits. A backup has the same layout whatever the server runs on: a Postgres database is copied into `querycast.db` too, and files come from the `blobs/` folder or the bucket.

With Docker, make a backup directory that UID 10001, the image's user, can write to:

```bash
mkdir backup
sudo chown 10001:10001 backup
```

With Docker Compose, this uses the server's own image, settings and data:

```bash
docker compose run --rm -v "$PWD/backup:/backup" querycast backup /backup
```

With `docker run`, mount your data volume, and use the image tag your server runs:

```bash
docker run --rm -e QUERYCAST_AUTH=none -v querycast-data:/data -v "$PWD/backup:/backup" ghcr.io/querycast/querycast backup /backup
```

To restore, stop the server and run `querycast restore` with the settings of the server you are restoring to:

```bash
querycast restore /path/to/backup --data-dir /srv/querycast/data
```

It restores into SQLite or Postgres and into the `blobs/` folder or a bucket, so a backup of one kind of server restores into another. A backup made by an older version is upgraded as it is restored; one made by a newer version is refused. Restore checks that every row arrived and that every file matches its SHA-256, and says what it restored:

```text
Restored SQLite at /srv/querycast/data/querycast.db: 12 reports, 40 saved versions, 5 share links, 3 accounts.
Restored 31 files; each matched its SHA-256.
```

It refuses a database that already holds data. To replace everything in one, add `--overwrite`. If a file in the backup is missing or damaged, or anything else fails, the data in the database is left as it was. Files already in the target are kept, and gc deletes the ones nothing uses.

Accounts, passwords and share links come back as they were. Everyone signs in again, unless the new server has the same `QUERYCAST_AUTH_SECRET` (or the `auth-secret` file from the old data directory). Keep a separate copy of `QUERYCAST_CREDENTIALS_KEY` and supply it to the restored server to decrypt Google credentials and database connections.

Restore a backup now and then into a scratch directory, and start a server on it: a backup nobody has restored is not a backup yet.

Keep backups as private as the server: the database holds every share link, so anyone with a copy can open the reports those links share until you revoke or reset them in the Share dialog.

## Upgrading

1. Read the [release notes](https://github.com/querycast/querycast/releases) for every version between yours and
   the new one.
2. [Take a backup](#backups-and-restoring) with the version you run now, and keep it until you are happy with the
   upgrade. It is how you go back.
3. Stop the server.
4. Replace the executable, or change the image tag, and run `querycast migrate` with the same settings as the server.
   It prints each change it makes to the database, or `Database is already up to date.` Starting the server would
   make the same changes, but without saying so.
5. Start the server.

The `user`, `report` and `job gc` commands from the new version, and `backup` on Postgres, refuse a database that
has not been upgraded yet. Upgrade it before using them.

## Rolling back

Database changes only go forward. An older version refuses to start on a database a newer one has changed.

If `querycast migrate` said `Database is already up to date.`, the older version still works: switch back to it. If
it applied changes, restore the backup from step 2 with the older version into an empty data directory or an empty
Postgres database (not with `--overwrite`: the older version refuses the upgraded database), and point the older
server at that. Anything people changed since the upgrade is lost.

## Troubleshooting

Settings the server cannot use stop it at startup, with a message that names the setting. Some problems are less
obvious:

- **`corrupted migrations: previously executed migration … is missing`.** A newer version of QueryCast has upgraded
  this database. Run that version or newer, or [roll back](#rolling-back).
- **`The database is missing migrations`.** A command from a newer version found a database that has not been
  upgraded. Run it with the version the server runs, or follow [Upgrading](#upgrading) first.
- **Permission denied on `/data` in Docker.** The image runs as UID 10001. A bind-mounted directory must be writable
  by it, for example `sudo chown -R 10001:10001 /srv/querycast/data`. Named volumes need nothing.
- **Nothing answers on port 8080.** Without sign-in, the executable listens on `127.0.0.1` only. To reach it from
  another machine, turn on [sign-in](#signing-in), or put a proxy on the same machine in front of it. In Docker,
  publish the port with `-p`.
- **The page loads at an IP address but not at a name such as `http://nas.local:8080`.** Without sign-in, the server
  answers only at `localhost` or an IP address. Set `QUERYCAST_BASE_URL` to that address, and make sure a proxy
  passes the name through in the `Host` header.
- **Sign-in fails, or returns to the sign-in page.** `QUERYCAST_BASE_URL` must be exactly the address people open,
  including `https://`, and a provider's redirect URI must start with it. Sessions are cookies that need HTTPS once
  the address uses it.
- **A provider sign-in is refused.** The email must be on `QUERYCAST_ALLOWED_EMAILS` or `QUERYCAST_ALLOWED_DOMAINS`,
  and the provider must mark it verified. See
  [Signing in with Google, Microsoft or another provider](#signing-in-with-google-microsoft-or-another-provider).
- **Everyone is signed out after moving the server.** Unless you set
  `QUERYCAST_AUTH_SECRET`, the key that signs sessions is generated in the data directory. Set it to the same value
  when you move to a new data directory.
- **A PostgreSQL, ClickHouse or MySQL source cannot connect.** The server must reach the database, not your browser. On a server with
  personal workspaces, private network addresses are refused unless `QUERYCAST_PRIVATE_NETWORKS=allow`. See
  [PostgreSQL sources](#postgresql-sources).
- **Adding a file fails behind a proxy.** The proxy must accept request bodies as large as the files people add, and pass
  the response on as it arrives. nginx refuses bodies over 1 MB unless you raise `client_max_body_size`.
- **Images fail with a bucket.** Browsers talk to the bucket directly, so its endpoint must be reachable from them and
  its CORS rules must allow your origin. See [Storing files in a bucket](#storing-files-in-a-bucket-minio-s3-r2).

For more detail, start the server with `QUERYCAST_LOG_LEVEL=debug`. If you are still stuck, see [Support](../../SUPPORT.md).
