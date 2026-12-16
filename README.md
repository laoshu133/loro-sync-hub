# Loro Sync Hub for Obsidian

Self-hosted, local-first synchronization and web editing for Obsidian vaults.

## Install the plugin

Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/laoshu133/loro-sync-hub/releases/latest). Put them in `.obsidian/plugins/loro-sync-hub/` in the vault, then enable **Loro Sync Hub** in Obsidian's Community plugins settings. To upgrade an existing installation of Obsidian Sync Hub, follow the [migration steps](apps/server/public/downloads/obsidian-sync-hub/setup.md#upgrade-from-obsidian-sync-hub) first.

The plugin requires an account on a Sync Hub server to create a remote vault and generate a device API key. The device key authenticates the plugin to the server you configure. The plugin sends note changes, attachments, their paths, and supported Obsidian configuration (such as workspace layouts and template settings) over the network to that server. The plugin stores the device key locally and keeps its connection data and Loro snapshots in the plugin directory.

The plugin enumerates vault files to find changes and reconcile deletions after connecting. File synchronization skips paths matched by the ignore rules in plugin settings. Only the Sync Hub server you configure receives the sync data.

## Scope

- One TypeScript monorepo for the Obsidian desktop/mobile plugin, Next.js server, and shared Loro logic.
- Whole-vault synchronization with path-based identity and configurable exclusion rules.
- Text CRDT merging, content-addressed attachments, durable outbox, and HTTP cursor exchange.
- On-demand WebSocket acceleration with HTTP fallback.
- Multi-user server foundation, Vault UUIDs, per-key vault access, history snapshots, and retention.
- Web vault browsing, full-text search, Markdown editing/preview, and attachments.

This is an early development version. Do not use it as the only copy of a production vault yet.

## Run

```sh
cp .env.example .env
# Set the database credentials.
docker compose up -d --build
```

Open `http://localhost:3000` and register with your chosen username and password. On a fresh installation, the first successful registration gives that account the Administrator role. Later accounts have the Guest role until an administrator approves them in **Settings → User management**. Approved users can create a vault and generate a device API key for one or more vaults. In Obsidian, enter the server URL and API key, choose an authorized vault, and apply the connection. Update a device key’s vault access on the API keys page.

When upgrading from a version that predates account roles, set `LEGACY_ADMIN_USERNAME` to the username of the account that should become the first administrator before starting the upgraded server. The account keeps its password and vaults. Other existing accounts become Users and keep their device keys. You can remove `LEGACY_ADMIN_USERNAME` after the first successful start.

## Develop

Create a project database on the shared development PostgreSQL service. Set `DATABASE_URL` in `apps/server/.env.local`, plus `LEGACY_ADMIN_USERNAME` when upgrading an installation that already has accounts and has not enabled roles. Set `PORT=3002` there if port 3000 is already in use. The application applies migrations when it starts.

```sh
pnpm install
npm run dev
```

Run `pnpm typecheck`, `pnpm test`, `pnpm build` for the plugin, and `pnpm build:server` for the Web application.

The root build writes `main.js` beside `manifest.json` and leaves the workspace output in `apps/plugin/main.js`. Install `main.js`, `manifest.json`, and `apps/plugin/styles.css` in a test vault's `.obsidian/plugins/loro-sync-hub/` directory.

The plugin settings show the sync status above **Sync now**. Use **Open sync log** to see recent results and failures. The log keeps up to 200 entries for the current plugin session.

## Architecture

See [docs/architecture.md](docs/architecture.md). The synchronization protocol is versioned and shared by all clients. The server accepts only idempotent, authenticated events. Text initialization is coordinated by the server to give concurrent editors a common base before CRDT deltas are merged.

## Validation status

- TypeScript checks, production builds, and 15 unit tests pass.
- Verified against a local Obsidian test vault: first upload, external CLI edits, Web-to-Obsidian editing, binary upload/download hash integrity, renames, and API key revocation.
- Web vault layout has been checked at desktop and 390px mobile browser widths.
- Docker Compose is the supported deployment target. The local host build is also available when container build resources are constrained.
- Real mobile devices, multi-device concurrent editing, delete/restore, retention, and long-running offline recovery still need integration validation before a production release.
