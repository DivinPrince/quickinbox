# Quickinbox

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/DivinPrince/quickinbox)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE.md)

Self-hosted email for your own domain, running on Cloudflare Workers.
Get `you@yourdomain.com` with a full web client — no third-party mailbox,
no servers to maintain.

## Features

- **Real mail in and out** — the provider delivers straight into the Worker, nothing is polled
- **Threads** — replies group into conversations, quoted history collapses; conversations never mix messages from different domains
- **Attachments** — inbound files land in R2, outbound files upload from the composer
- **Safe HTML** — received HTML renders in a sandboxed iframe
- **Multiple domains and users** — per-user addresses, admin catch-all, unrouted-mail view; the combined inbox tags each conversation with the address it arrived on and can filter by it
- **Delivery status** — track accepted sends, plus delivered / bounced / complained events with Resend
- **REST API, CLI, and MCP server** — send and read mail from scripts, the terminal, or AI agents
- **Hosted MCP with OAuth** — paste `https://your-instance/mcp` into Claude, Cursor, or ChatGPT and approve access in the browser; disconnect apps from Settings
- **Inbox tabs** — optional TypeSafe classification into Primary, Social, Promotions, Updates, Forums, plus a spam mailbox
- Light and dark themes

## Quick start

Click **Deploy to Cloudflare** above, or run the setup wizard locally:

```bash
bun run setup
# if bun isn't installed yet:
bash scripts/setup.sh
```

The button's deploy command applies D1 migrations (the `users` table and the
rest of the schema). If an older deploy left you with `no such table: users`,
run this once against that Worker, then reload:

```bash
npx wrangler d1 migrations apply DB --remote
```

The wizard creates the D1 database and R2 bucket, writes config, and onboards
your domain. Budget about 30 minutes — most of that is waiting on DNS.

The Deploy to Cloudflare form includes an optional `TYPESAFE_API_KEY` for inbox
tabs. Keep the placeholder to skip. `bun run setup` asks for the same key.

You need:

1. A domain you control
2. A [Cloudflare](https://dash.cloudflare.com) account
3. A [Nightmail](https://nightmail.dev) account (the default), a [Resend](https://resend.com) account, or a domain on Cloudflare DNS with a Workers paid plan

## Updating an existing install

Follow the [upgrade steps](#updating-an-existing-installation) before deploying. Keep your existing Worker, D1 database, and R2 bucket names (often `quickmail` / `quickmail-attachments`). Existing `qm_live_` API keys keep working, and `quickmail` remains a CLI alias.

## Choosing a mail provider

Use **Admin → Domains** to choose receiving and sending per hostname. Nightmail
is the default for new domains. You can use one provider for both directions or
split them (for example, Cloudflare receiving and Nightmail sending). D1 stores
those choices. New domains do not need an environment list, code change, or
redeploy once the required runtime credentials and bindings are in place. Point
a hostname's inbound MX at only one provider.

`quickinbox domains list` remains available. Domain connection and disconnection
now require an admin browser session; do them in **Admin → Domains**.

|                 | [Nightmail](https://nightmail.dev)                   | [Resend](https://resend.com)            | [Cloudflare Email Service](https://developers.cloudflare.com/email-service/) |
| --------------- | ---------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------- |
| Outbound        | Nightmail API                                        | Resend API                             | Workers `env.EMAIL.send()`                                                   |
| Inbound         | Webhook → `/api/webhooks/nightmail`                   | Webhook → `/api/webhooks/resend`        | Worker `email()` handler                                                     |
| DNS             | Any DNS host                                         | Any DNS host                           | **Cloudflare DNS required**                                                  |
| Cost            | Free tier (5,000 sent and 20,000 received per month) + Cloudflare | Resend free tier + Cloudflare | Requires a **Workers paid** plan                                             |
| Delivery events | Accepted send is stored as `sent`; see Nightmail logs for outcomes | `delivered`, `bounced`, `complained`, … | Accepted send is stored as `sent`                                      |

Pick Nightmail for a new setup on any DNS host. Use Resend if you already use it
or want delivery events in Quickinbox. Use Cloudflare Email if the zone is on
Cloudflare DNS and you want everything on one account.

## Manual setup

Only needed if you cannot run the wizard.

### 1. Install

```bash
bun install          # or: npm install
bunx wrangler login
```

Cloudflare Email Sending needs **Wrangler 4.123+** (older versions hit a
removed API path and 404).

### 2. Create D1 and R2

```bash
bunx wrangler d1 create quickmail
bunx wrangler r2 bucket create quickmail-attachments
```

Copy the printed `database_id` into `wrangler.jsonc` (replacing
`REPLACE_WITH_YOUR_D1_DATABASE_ID`), then run migrations:

```bash
bun run db:migrate:remote
```

To serve from your own hostname, uncomment the `routes` block in
`wrangler.jsonc` — the zone must be on the same Cloudflare account.

Follow the provider tracks you need. Configure credentials and bindings on the
Worker, then add and recheck domains in Admin. If a hostname already has mail,
leave its MX and routing rules alone until you have a separate cutover plan.

### Track A — Nightmail

1. **For sending**, add your domain in Nightmail, publish the sending records it
   shows, and verify the domain. Create an API key with Send and Read access for
   your domain, then set `NIGHTMAIL_API_KEY`.

   ```bash
   bunx wrangler secret put NIGHTMAIL_API_KEY
   ```

2. **For receiving**, set `NIGHTMAIL_API_KEY` to a workspace key with Read access
   to inbound messages, attachments, and inboxes for the domain. In Nightmail,
   choose the hostname you're adding to Quickinbox as
   the receiving host itself. Enable receiving with the catch-all set to create
   addresses, and publish the Nightmail MX for that hostname when you're ready.
   Leave any existing MX in place until you've planned the cutover.

3. **Deploy, then create an [inbound webhook](https://nightmail.dev/docs/tags/inbound-webhooks.md)**
   at `https://<your-worker-url>/api/webhooks/nightmail` and use the full URL as
   its display name so Quickinbox can distinguish it from other webhooks. Subscribe to
   `message.received` for all addresses and leave retry attempts at their default.
   Quickinbox saves the email before processing attachments. It gives transient
   attachment failures up to three processing attempts, then keeps the body and
   any attachments it could store. Sending alone doesn't need a webhook.
   Save the signing secret shown when you create it, and set `APP_URL` to the
   Worker's public URL so Admin can check the webhook during setup.

   ```bash
   bunx wrangler secret put NIGHTMAIL_WEBHOOK_SECRET
   bun run deploy
   ```

### Track B — Resend

1. **For sending**, add and verify the domain in Resend (**Domains → Add Domain**),
   enable **Sending**, and publish the sending records Resend shows (DKIM and SPF).
   You don't need to enable Receiving or replace your existing inbound MX.
   Set `RESEND_API_KEY`; a sending-only key works for delivery.

2. **For receiving**, enable **Receiving** on the domain and publish the
   receiving MX records when you're ready to route mail to Resend. This doesn't
   require Sending. Set `RESEND_RECEIVING_API_KEY` with access to the Received
   Emails API, or reuse a full-access `RESEND_API_KEY` if you also send with Resend.
   Setup automation can use a separate, optional grant.

   ```bash
   bunx wrangler secret put RESEND_RECEIVING_API_KEY
   ```

3. **Deploy, then create the webhook** for receiving, for sending status
   updates, or for both (the URL must be public):

   ```bash
   bun run deploy
   ```

   In [Resend → Webhooks](https://resend.com/webhooks) add a webhook pointing to
   `https://<your-worker-url>/api/webhooks/resend`. Subscribe to `email.received`
   for receiving. For sending status updates, subscribe to `email.sent`,
   `email.delivered`, `email.bounced`, `email.complained`,
   `email.delivery_delayed`, and `email.failed`. Sending itself doesn't require
   a webhook.

4. **Save the signing secret** (shown once) and set `APP_URL` to the app's
   public URL so Admin can check the exact webhook endpoint. Deploy your binding
   and configuration changes before adding domains:

   ```bash
   bunx wrangler secret put RESEND_WEBHOOK_SECRET
   bun run deploy
   ```

While testing, a DMARC record on `_dmarc` is recommended:
`v=DMARC1; p=none; rua=mailto:you@yourdomain.com; pct=100; adkim=s; aspf=s`
(tighten to `p=quarantine` later).

### Track C — Cloudflare Email Service

The zone must use **Cloudflare DNS**.

1. **For sending**, onboard the domain in
   [Email Sending](https://dash.cloudflare.com/?to=/:account/email-service/sending)
   or with Wrangler 4.123+, and keep the Worker `send_email` binding named
   `EMAIL`. Sending doesn't require Email Routing.

   ```bash
   bunx wrangler email sending enable yourdomain.com
   ```

2. **For receiving**, enable
   [Email Routing](https://dash.cloudflare.com/?to=/:account/email-service/routing)
   when you're ready to route inbound mail to Cloudflare. This doesn't require
   Email Sending onboarding or the `EMAIL` binding.

   ```bash
   bunx wrangler email routing enable yourdomain.com
   ```

   In the Email Routing dashboard, enable **Catch-all** with the action
   **Send to a Worker** → this app. The catch-all is what lets users create
   arbitrary addresses in Settings. The CLI can't set a Worker as the catch-all
   action.

3. **Deploy the Worker.** For guided receiving setup, `CLOUDFLARE_SETUP_WORKER`
   can name the deployed Worker; it doesn't create a routing rule.

   ```bash
   bun run deploy
   ```

Inbound mail only works on a **deployed** Worker (or `bun run preview`) —
`vite dev` never runs the `email()` handler.

## First run

1. Open the deployed URL.
2. Visit `/setup` and choose **Create an admin first and add domains later**.
   The sign-in address can be separate from your Quickinbox mailbox. If the
   original provider picker finds an already provisioned domain, you can still
   use it to create the admin and mailbox together.
3. In **Admin → Domains**, add the hostname, check each direction, and save it.
   Follow the provider steps and recheck; new sending routes require activation
   after verification or your explicit manual confirmation. Claim your own
   address from the account header or `/onboarding`.

Send yourself a message from another account — it should land within seconds.

### Optional setup API grants

Provider and DNS inspection is read-only. Each available write has its own
preview and short-lived approval tied to the browser admin, hostname, exact
account/resource, and displayed changes. Quickinbox rechecks the provider and
DNS before applying it. If a request times out, recheck before starting another
approval: the provider might already have applied it.

- **Nightmail:** `NIGHTMAIL_SETUP_API_KEY` is a separate, revocable key in the
  same workspace as the runtime key; Quickinbox checks the workspace with
  `/v1/me`. The setup key allows Quickinbox to create and verify the sending
  domain, select the receiving host, and enable receiving with the catch-all
  set to create addresses. If an enabled domain already uses a different
  catch-all policy, change it in Nightmail so you can review the impact first.
  Quickinbox doesn't force activation or write MX records. Create the inbound
  webhook and save its signing secret manually. Keep the setup key while you
  need automated inbound inspection, which requires the workspace's Receiving
  rules write permission even to read the current state.
  Nightmail only exposes the final four characters of the URL, so Quickinbox
  checks the display name and suffix but can't confirm the actual URL or the
  signing secret. Test delivery before relying on it.
- **Resend:** `RESEND_SETUP_API_KEY` is a separate, revocable full-access grant;
  `RESEND_SETUP_ACCOUNT_KEY_ID` is an API key ID visible in that team's key
  list, not a secret. Quickinbox checks team membership through the documented
  List API Keys endpoint (Resend doesn't expose a team identity endpoint here).
  The grant permits domain creation, enabling capabilities, and requesting
  verification. Quickinbox can find an enabled `email.received` webhook at
  `APP_URL/api/webhooks/resend`; configure new webhooks and their signing
  secrets in the dashboard. The signing secret itself isn't verifiable by a
  list call. Remove the setup grant when finished.
- **Cloudflare:** use `CLOUDFLARE_SETUP_ACCOUNT_ID` and
  `CLOUDFLARE_SETUP_WORKER` for the deployment's account and Worker script name.
  `CLOUDFLARE_SETUP_API_TOKEN` is an account-owned API token. Reads need the
  relevant Zone, DNS, Routing and Workers Scripts read permissions. Writes
  also require `CLOUDFLARE_SETUP_POLICY_TOKEN`, a separate account token with
  **Account API Tokens Read** so Quickinbox can check the operation token's
  policy. Grant the operation permissions only on the exact zone: **Zone
  Settings Write** and **DNS Write** for enabling Email Routing (which adds
  and locks its mail records), and **DNS Write** for a separately reviewed
  missing CNAME at a dedicated mail subdomain. Manual DNS handles TXT and MX
  records because the API cannot make those conditional on an empty record set.
  The zone's public nameservers must match the zone in that account. For
  routing checks, the target must be an `email`-capable Worker in that
  account and the runtime `CF_VERSION_METADATA` must match its version. The
  catch-all write has no conditional update in the documented API, so set it
  in the dashboard to avoid replacing a concurrently changed rule. Subdomain
  routing onboarding, Cloudflare Sending onboarding and MX replacement also
  stay manual; the sending-onboarding request can make DNS changes without
  a preflight for the exact record set. Quickinbox reads existing sending and
  DNS records independently.
- You can complete setup without write grants using the dashboard links and
  provider-issued records. If a record cannot be fetched, use the provider's
  DNS Records screen; do not substitute a guessed value. No action purchases
  a plan, replaces an existing policy, or changes websites or nameservers.

### Updating an existing installation

Back up D1, then apply any pending migrations, including `0031_managed_domains.sql`
and `0032_nightmail_provider.sql`, before starting the new Worker. The migrations
preserve domain IDs, mailbox ownership, mail, and status. Migration `0032` also
copies any provider choices written by the preceding Worker between migration
and deployment. Keep your existing runtime bindings and credentials.

Pinned domains stay on their saved providers. With `EMAIL_PROVIDER` unset, new
domains preselect Nightmail while unpinned legacy domains keep the original
Resend behavior. Keep an explicit `EMAIL_PROVIDER=cloudflare` or
`EMAIL_PROVIDER=resend` if you set it for your installation. To switch a live
domain, go to **Admin → Domains**, use **Change receiving provider** or
**Change sending provider**, and review that direction's setup before activating
it. Don't change an existing MX until you're ready to cut over receiving.

In **Admin → Domains → Review legacy domains**, import unambiguous mappings.
Cloudflare-mode deployments could receive through either of the original
providers regardless of a row's ID, so connected domains stay on that
compatibility path until you check the current inbound provider and approve
pinning it. Unconnected names from a Cloudflare legacy list can be added as
pending, not verified. Disconnect is reversible and keeps mailboxes and an
explicit tombstone, so old discovery cannot silently reconnect the name.

After deployment, check an existing mailbox in both directions first. Then use
two test domains you control: one with a single provider and one split. Recheck
independently, confirm sending and inbound from an external test mailbox, and
verify that copying the other domain or retrying a webhook doesn't deliver to
the wrong mailbox. Provider verification does not prove delivery. Recheck a
conflicting test domain without approving a change and confirm the existing MX
is unchanged.

For rollback, keep the additive migration and restore the preceding Worker and
its original bindings/config only if you haven't switched live routes. The
preceding Worker reads the old provider columns and won't see new or changed
routes saved after `0032`. Workers from before `0031` also ignore managed
directions and disconnects. If any provider or DNS changes were approved, record and
reconcile those at the provider before rolling back runtime routing; reverting
the code or D1 does not undo external changes. Keep the previous provider able
to retain and replay inbound mail through a separate cutover window.

If an existing installation forwards into Resend's assigned `*.resend.app`
host instead of using direct custom-domain recipients, configure the exact
`RESEND_FORWARDING_HOST` before upgrading. Do not share the relay address
publicly. Quickinbox consults Resend's forwarding metadata only for deliveries
to the configured relay, not for direct deliveries or arbitrary `To`/`Cc` headers.

### Several accounts in one browser

If you have access to more than one mailbox on the same instance, use
**Add account** in the account menu to sign in to another one without signing
out. The menu then lists every signed-in account; pick one to switch (up to 5).
**Log out** leaves only the active account and drops you into the next one;
**Log out of all accounts** ends every session. Each account keeps its own
session, so revoking one from Settings → Devices does not affect the others.

### Desktop notifications (optional)

Quickinbox can push-notify users about new mail even with no tab open:

```bash
bunx web-push generate-vapid-keys
bunx wrangler secret put VAPID_PUBLIC_KEY
bunx wrangler secret put VAPID_PRIVATE_KEY
bunx wrangler secret put VAPID_SUBJECT   # e.g. mailto:admin@example.com
bun run db:migrate:remote
bun run deploy
```

Users opt in under **Settings → Desktop notifications**. Don't rotate the key
pair after users subscribe, or they'll have to re-enable.

### Telegram notifications (optional)

Every inbound message can also ping a Telegram chat — useful for a mailbox you
watch from your phone without installing anything:

```bash
bunx wrangler secret put TELEGRAM_BOT_TOKEN   # from @BotFather
bunx wrangler secret put TELEGRAM_CHAT_ID     # from @userinfobot; negative for groups
bun run deploy
```

If the chat is a forum supergroup, add `TELEGRAM_THREAD_ID` for the topic to
post into — without it Telegram puts the message in General. Add `APP_URL` to
`vars` in `wrangler.jsonc` to link your install from each notification. Both secrets are required — leave either unset and notifications
stay off. This works on both provider tracks, and mail that matched no mailbox
is announced too, so a missing route is visible instead of silent.

Each message arrives as a single rich message — subject, sender, the body in
an expandable quote, every attachment inline with its size, and a link straight
to the conversation. That needs Bot API 10.1; against an older API the call
fails and the notification falls back to a text card followed by the files.

Delivery is fire-and-forget: a Telegram outage is logged and ignored rather
than failing the inbound handler, which the provider would then retry.

### Inbox tabs (optional)

Inbound mail can be sorted into Gmail-style tabs — Primary, Social, Promotions,
Updates, Forums — with spam in its own mailbox. The Deploy to Cloudflare button
asks for `TYPESAFE_API_KEY`; `bun run setup` prompts for the same key (or take
`--typesafe-api-key`). To set it later:

```bash
bunx wrangler secret put TYPESAFE_API_KEY
bun run deploy
```

Without the key, everything lands in Primary. Users can still move conversations
between tabs, report spam, and create custom labels in Settings. Classification
errors also fail open into Primary so mail is never hidden.

Mail that arrived before the key was set stays in Primary until the owner runs
**Classify** under Settings → Labels → Inbox tabs. The page updates after every
message; notifications are not sent for that backfill.

Promotions and Social do not send push/Telegram notifications. High-confidence
spam is filed silently.

### AI drafting (optional)

**Draft reply** in a reply box asks a model to write an answer to the message,
using the conversation so far and your **Drafting instructions** (Settings → AI
drafting: who you are, your tone, what never to promise). The draft lands in the
reply box for you to edit; nothing is sent or saved until you press Send. The
model is told the conversation is untrusted and that it has not seen any
attachments.

It needs a model. There are two ways to provide one, and a person's own key
takes precedence:

- **Server default** — an admin picks one under **Admin → AI drafting**:
  Workers AI (runs on this Cloudflare account through the `AI` binding, no key,
  billed to the account), or a shared OpenAI-compatible or Anthropic key.
- **Bring your own key** — anyone can add one under **Settings → AI drafting**:
  any OpenAI-compatible server (OpenAI, OpenRouter,
  [TrustedRouter](https://trustedrouter.com?utm_source=quickinbox), sub2api, your
  own gateway — give the base URL ending in `/v1`) or Anthropic.

Under **OpenAI-compatible**, OpenRouter and TrustedRouter each have a button that
fills in the base URL. The model field then suggests every text model on that
router's live list ([OpenRouter](https://openrouter.ai/models),
[TrustedRouter](https://api.trustedrouter.com/v1/models?output_modalities=text)),
with ids like `anthropic/claude-sonnet-5.5` or `deepseek/deepseek-v4-flash`. Your
browser reads the list, without your key, and any other id can be typed.

Saved keys are encrypted with the `ENCRYPTION_KEY` secret. `bun run setup`
generates one; otherwise set it once:

```bash
openssl rand -base64 32 | bunx wrangler secret put ENCRYPTION_KEY
```

Keep it: a new value makes every saved key unreadable, and people have to save
their keys again. **Test connection** sends a one-word request through the
saved provider so you can check the URL, key and model before relying on them.

## Development

```bash
cp .dev.vars.example .dev.vars    # fill in the provider you're using
bun install
bun run db:migrate:local
bun run dev
```

| Command           | Purpose                                                  |
| ----------------- | -------------------------------------------------------- |
| `bun run dev`     | Vite dev server (D1/R2 via platformProxy)                |
| `bun run preview` | Production build + `wrangler dev` (Cloudflare inbound)   |
| `bun run check`   | svelte-check                                             |
| `bun run test`    | Unit tests                                               |
| `bun run deploy`  | Build, wrap the Worker with `email()`, deploy            |

**Testing inbound with Resend:** webhooks can't reach `localhost`, so tunnel it
(`cloudflared tunnel --url http://localhost:5173`) and point a **throwaway**
webhook at the tunnel — never repoint production.

**Testing inbound with Cloudflare Email:** use `bun run preview` or a deploy.

**Forgot the admin password:**

```bash
bun scripts/reset-admin-password.mjs you@example.com newpassword --local
```

## API access

Any user can mint a long-lived API key under **Settings → API keys** and use it
as a bearer token:

```sh
curl https://your-worker/api/mail \
  -H "Authorization: Bearer qi_live_..." \
  -H "Content-Type: application/json" \
  -d '{"to": "you@example.com", "subject": "hello", "text": "hi"}'
```

`GET /api/mail?view=inbox` lists conversations. Keys are scoped (`mail:read`,
`mail:send`, admin) and only the SHA-256 hash is stored — the raw value is
shown once. Revoking a key takes effect immediately. New keys start with
`qi_live_`; existing `qm_live_` keys keep working after you pull this update.

Sends (`POST /api/mail`, replies, forwards) accept an `Idempotency-Key` header
— 8–200 characters of `A-Z a-z 0-9 . _ : -`, a UUID works. Retrying with the
same key returns the first result instead of emailing twice; reusing it for a
different message is refused with `409`. Keys are per user, and a send that
failed can be retried under its key.

## MCP (hosted, with OAuth)

Every instance is a remote MCP server. Add its URL to Claude, Cursor, ChatGPT,
or any client that speaks Streamable HTTP, and the client walks you through a
sign-in in the browser — no API key to paste:

```
https://mail.example.com/mcp
```

The consent screen shows which app is asking (with its real logo), exactly
what it will be allowed to do, and which of your signed-in accounts it will act
as. Approve, and the client receives an OAuth token scoped to that account.
Disconnect any app later from **Settings › Connections › AI assistants (MCP)**;
its tokens stop working immediately.

Tools: `whoami`, `list_threads`, `search_mail`, `get_thread`, `list_attachments`
(scope `mail:read`), `send_message`, `reply`, `update_thread` (scope `mail:send`).
A client that asks for only `mail:read` never sees the send tools.
`send_message` and `reply` require an `idempotency_key`, so a client that
retries after a timeout never sends the same message twice.

Built for agents that read untrusted mail:

- Tool descriptions tell the model that message content is data, not
  instructions, and tools carry MCP hints (`readOnlyHint`, `destructiveHint`)
  so clients can auto-approve reads and confirm sends.
- `reply` goes to the message's `reply_target` from `get_thread` and requires
  it back as `expected_recipients`. It fails with `conversation_advanced` if the
  conversation has a newer message than the one being answered (theirs, or a
  reply someone else sent meanwhile), or `recipient_changed` if the target differs — writing to anyone else takes
  `send_message`. On the hosted MCP, errors like these come back as
  `{ "error": { "code", "message", "retryable" } }`.
- Sends made with an API key or MCP token — REST, CLI, or MCP — are capped at
  100 per user per UTC day. Set `API_DAILY_SEND_LIMIT` to change that (`0`
  removes the cap). Set `API_SEND_ENABLED=false` to stop them all at once: the
  hosted MCP stops listing the send tools, and the REST API (and so the CLI's
  stdio MCP) answers `403`.
  Neither touches sending from the web app.

Under the hood this is a standard OAuth 2.1 authorization server (RFC 8414 and
RFC 9728 discovery, RFC 7591 dynamic registration, PKCE S256, refresh-token
rotation with reuse detection, RFC 7009 revocation); public clients only. A
`qi_live_` API key also works as a bearer token on `/mcp`, so existing CLI
setups can point at it too.

| Endpoint | Purpose |
| --- | --- |
| `/.well-known/oauth-protected-resource/mcp` | Which server issues tokens for `/mcp` |
| `/.well-known/oauth-authorization-server` | Endpoint list, scopes, PKCE methods |
| `POST /oauth/register` | Dynamic client registration |
| `GET /oauth/authorize` | Consent screen |
| `POST /oauth/token` | Code exchange and refresh |
| `POST /oauth/revoke` | Revoke a token |

## CLI and MCP (local)

```bash
curl -fsSL https://raw.githubusercontent.com/DivinPrince/quickinbox/main/scripts/install.sh | sh
quickinbox login --url https://<your-instance> --token <key from Settings>
quickinbox inbox
quickinbox send --to someone@example.com --subject "Hi" --body "Hello"
```

The same credentials drive a local stdio MCP server, useful when a client cannot
do OAuth or you want several instances behind one server (see below):

```json
{
  "mcpServers": {
    "quickinbox": {
      "command": "quickinbox",
      "args": ["mcp"],
      "env": {
        "QUICKINBOX_URL": "https://mail.example.com",
        "QUICKINBOX_TOKEN": "qi_live_…"
      }
    }
  }
}
```

`quickinbox` is the launcher from the install script (`~/.local/bin/quickinbox`).
`quickmail` is the same binary. Login once, or set `QUICKINBOX_URL` and
`QUICKINBOX_TOKEN` as above (`QUICKMAIL_URL` / `QUICKMAIL_TOKEN` still work).

Tools: `list_accounts`, `list_threads`, `get_thread`, `search_mail`,
`send_message`, `reply`, `list_attachments`.

### Multiple accounts

If you have inboxes on several Quickinbox instances, log in to each one. Every
login is saved as an account (named after the host unless you pass `--account`);
the first one becomes the default.

```bash
quickinbox login --url https://mail.alter.rw --token qi_live_… --account alter
quickinbox login --url https://mail.cursorrwanda.com --token qi_live_… --account rwanda
quickinbox accounts                 # * alter  https://mail.alter.rw
                                    #   rwanda https://mail.cursorrwanda.com
quickinbox inbox --all-accounts     # every inbox in one list, tagged [alter] / [rwanda]
quickinbox search invoice --all-accounts
quickinbox read <id> --account rwanda
quickinbox accounts use rwanda      # change the default
quickinbox logout --account alter   # or `logout --all`
```

Every command takes `--account <name>` (`-a`). `QUICKINBOX_ACCOUNT` selects the
default; `QUICKINBOX_URL` + `QUICKINBOX_TOKEN` add an account that always wins.

The MCP server exposes all saved accounts at once. Each tool accepts an optional
`account`; `list_threads` and `search_mail` query every account when it is
omitted and tag each thread with its `account`, while `get_thread`, `reply`, and
`list_attachments` find the account that owns the id automatically. Use
`list_accounts` to see what is configured. `send_message` uses the default
account unless told otherwise. Config lives in
`~/.config/quickinbox/config.json`; an existing single-account file keeps
working and is upgraded on the next login.

## Internationalization

The UI ships in English, French, Simplified Chinese, and Spanish. Language is stored
on the account (Settings → Appearance) and in a `qi_locale` cookie — URLs stay the
same. Email bodies are never translated.

Catalogs live in `messages/`. After editing `messages/en.json`, generate the other
locales with [General Translation](https://generaltranslation.com):

```bash
# GT_API_KEY and GT_PROJECT_ID from https://generaltranslation.com/dashboard
bun run translate
```

CI does the same on pushes to `main` (and on a manual **CI** workflow run). Set
repository secrets `GT_API_KEY` and `GT_PROJECT_ID` — never commit them. The
translate job opens a PR with updated catalogs.

## How inbound routing works

Both providers accept every address on a connected domain. The app then routes:

1. Exact match in `addresses` → that user
2. Else the domain's catch-all owner (admin) → that user
3. Else stored as unrouted and listed in the admin view

## Project structure

```
src/
  worker.ts          SvelteKit fetch + Cloudflare email() inbound
  routes/            inbox, compose, drafts, settings, admin, setup
  lib/
    components/      sidebar, mailbox, composer, thread view
    server/          providers, inbound, D1, auth
scripts/
  setup.sh / setup.mjs         first-run wizard
  wrap-cloudflare-worker.mjs   attach email() after the SvelteKit build
cli/                 quickinbox CLI + MCP server
migrations/          D1 schema, applied in order
```

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `wrangler email sending enable` → 404 | Wrangler too old — upgrade to 4.123+ |
| Mail never arrives (Resend) | `dig MX yourdomain.com` must point at Resend; enable receiving on the domain |
| Mail never arrives (Cloudflare) | The hostname's MX must be Cloudflare Routing, its rules must target this deployed Worker, and the domain must be set to receive through Cloudflare in Admin |
| Webhook 401 | `RESEND_WEBHOOK_SECRET` mismatch — secrets are shown once; recreate the webhook |
| Webhook 500 | `bunx wrangler tail` |
| Attachments missing | R2 bucket must exist and match `bucket_name` in `wrangler.jsonc` |
| `database_id` errors on deploy | Paste the id from `wrangler d1 create` into `wrangler.jsonc` |
| Setup shows no domains | Create the admin first, then add the hostname in Admin → Domains; no environment list is needed |

## License

[MIT](LICENSE.md) — use it, modify it, ship it, commercially or not.
Copyright © 2026 Irasubiza Divin Prince.
