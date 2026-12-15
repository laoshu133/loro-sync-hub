# Loro Sync Hub architecture

## Product

Loro Sync Hub provides local-first sync and web editing for Obsidian vaults. It is not an Obsidian desktop streaming container and does not require a long-lived connection for correctness.

## Components

- `apps/plugin`: cross-platform Obsidian adapter, vault events, editor events, durable outbox, and filesystem reconciliation.
- `apps/server`: Next.js App Router, HTTP APIs, management UI, web editor, PostgreSQL persistence, and optional WebSocket acceleration.
- `packages/core`: Loro documents, full-state-to-increment reconciliation, local snapshots, and outbox.
- `packages/protocol`: versioned event contracts, normalized path handling, portable hashing, and binary encoding.

## Web workspace

The authenticated App Router group mounts one `MainLayout` with the SVG home link, vault commands, Settings, and sign-out. Desktop uses a left rail. At 768px and below the same controls occupy top and bottom rows and the page body occupies the full width. Settings contains Account and API keys, with connection instructions on the API keys page. Shared tokens define the typography, background, borders, and controls. Scoped Obsidita styles apply inside the editor and its dialog boundary.

The owned vault route establishes the active vault. The home route always shows the user’s vaults, including the file count and latest activity for each. Sign-in opens the only vault automatically when the account has exactly one. Cross-vault navigation loads a fresh editor document to isolate Obsidita's per-document store and queued saves. The note path in the URL restores the active note after a reload.

Vault navigation follows the order in Obsidita's default ribbon at `fde9a71`. Sync Hub stores Web bookmarks and short links per vault and updates their targets on rename. Imported Obsidian bookmarks open files, folders, searches, and tags from the same sidebar. Short links use the same session and vault ownership checks as regular note URLs.

The Obsidian plugin reads standard configuration from the vault's configuration directory. Web uses fields from `app.json`, `daily-notes.json`, `templates.json`, `bookmarks.json`, `workspace.json`, and `workspace-mobile.json`. The configuration endpoint accepts `workspaces.json` for compatibility with installed plugins. The endpoint checks the device key's Vault grant and stores each file by Vault UUID and source modification time. The plugin persists its publication checkpoint for the current binding. Web reads its snapshots with an owner's session. Configuration flows from Obsidian to Web through its own endpoint. Note and attachment operations continue through the cursor-based event log.

The Web workspace restores available tabs, the active document, the editor mode, and supported sidebar state. A direct note URL selects that document. Mobile prefers the mobile workspace and starts with its sidebar closed. Daily notes use the configured folder, format, and template. The template picker uses the configured folder and its subfolders. The app settings also supply note and attachment destinations and supported editor defaults.

## Resource model

A normalized, NFC Unicode vault-relative path is the primary key. A recognized rename retains the Loro document; an unrecognized move is a delete plus create. Concurrent text creation uses a server-confirmed initial update as the common base. Subsequent text edits are Loro updates. Binary content is stored separately by SHA-256.

Startup pulls the available server pages before the initial local scan. A device cursor ahead of the server is treated as a backup or binding mismatch and the server rejects the exchange before accepting writes. New files may upload immediately. Never combine independent full-document inserts as a substitute for a common CRDT base.

## Capture and application

The plugin consumes CodeMirror editor changes for active notes and vault `create`, `modify`, `rename`, and `delete` events for all files. Per-file work is serialized; unrelated files may be processed concurrently. Repeated file events are debounced and deduplicated by content hash.

Desktop startup and periodic reconciliation supplement Obsidian events to catch external writes. Mobile avoids periodic scans; explicit consistency checks remain available. Remote writes are marked by expected content and path to prevent event loops. Active-editor reconciliation must save/coordinate unsaved text before applying remote content.

## Transport

The Obsidian client persists content events in its outbox before HTTP exchange. Web writes commit on the server under the same vault lock used for plugin exchange. The exchange endpoint accepts at most 100 events with stable event IDs and returns newly committed events after a monotonically increasing cursor. PostgreSQL keys those cursor positions by vault. Vaults have an immutable UUID. The workspace supports creating and deleting vaults. An owner must confirm deletion, which removes the vault’s records and access grants. Web URLs and older clients can resolve the owner and vault name to that UUID. The exchange also checks the last acknowledged event when the client supplies it. A lost response is retried safely. Large binary data has separate HTTP endpoints.

HTTP works alone. WebSocket notifies active clients of new events and serves pull requests over the same protocol. The plugin continues adaptive HTTP exchange while the WebSocket reconnects. The web workspace refreshes the tree and current note over HTTP when notifications or visible-page polling indicate changes. Mobile background execution is not guaranteed.

## Authentication

The web application uses username/password and revocable HTTP-only sessions. Plugins authenticate with device API keys. Each key has an editable set of vault UUIDs owned by its account. The plugin uses the key to discover authorized vaults and can verify a name if discovery is unavailable. The server stores API key hashes and displays a newly generated key in the current page until dismissal or reload. HTTPS deployments set Secure on the session cookie through the TLS proxy. The plugin exchanges its API key for a short-lived, single-use WebSocket ticket. The current plugin sends the ticket in the WebSocket subprotocol. Both transports check vault ownership and revocation.

The first successful public registration on an empty database creates an account with the submitted username and the Administrator role. It records initialization in the same database transaction. Later registrations create Guest accounts. Guests can sign in to check approval status. Users and administrators can access their own vaults. Administrator settings expose account details and read-only vault summaries across accounts. Role changes are recorded and serialized so at least one administrator remains. Demoting an account to Guest revokes its device keys and closes its realtime connections.

## Recovery

Changing credentials for the same vault and history retains its cursor and outbox. Switching history preserves the old state locally. If both sides have files, the plugin offers Keep both, Prefer local, or Prefer server for conflicts and merges only the current remote files, so historical deletions cannot erase unrelated local files. An empty target can be initialized from local files after confirmation.

Every committed content event creates a historical snapshot. Snapshots have a configurable retention period. Restoration is a new normal sync event, not a database rewrite. The web workspace can inspect and restore text snapshots, including versions from before a rename. The trash view lists recent file deletions. Restore appends an upsert to the vault event log. Removing an entry from the view records its dismissal and preserves retained history.

## Before production

Extend bounded work scheduling, binary idle snapshots, retention verification, and the trash UI. Add deterministic multi-client tests for simultaneous creation, rename/edit, delete/edit, atomic file replacement, offline transitions, retry after timeout, process termination, and mobile foregrounding. Run real desktop and mobile Obsidian E2E tests before recommending it for a primary vault.
