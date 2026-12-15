import { desc, eq } from "drizzle-orm";
import { revokeApiKeyAction } from "@/lib/actions";
import { requirePageUser } from "@/lib/page-user";
import { getDb } from "@/lib/db";
import { apiKeys, apiKeyVaults } from "@/lib/schema";
import { loadAccountVaults } from "@/lib/account-vaults";
import surface from "@/components/surface.module.css";
import { EditKeyScope } from "./edit-key-scope";
import { CreateKeyForm } from "./create-key-form";
import { AgentSetup } from "./agent-setup";
import styles from "./keys.module.css";

const formatDate = (date: Date) => date.toISOString().slice(0, 10);

export default async function KeysPage() {
  const user = await requirePageUser();
  const [keys, vaults, scopes] = await Promise.all([
    getDb().select({
      name: apiKeys.name, prefix: apiKeys.prefix,
      createdAt: apiKeys.createdAt, lastUsedAt: apiKeys.lastUsedAt,
    }).from(apiKeys).where(eq(apiKeys.username, user.username)).orderBy(desc(apiKeys.createdAt)),
    loadAccountVaults(),
    getDb().select({ prefix: apiKeyVaults.keyPrefix, id: apiKeyVaults.vaultId }).from(apiKeyVaults)
      .innerJoin(apiKeys, eq(apiKeys.prefix, apiKeyVaults.keyPrefix)).where(eq(apiKeys.username, user.username)),
  ]);

  return <section className={surface.page}>
    <header className={surface.heading}>
      <h1>API keys</h1>
      <p>Choose which vaults each device key can access.</p>
    </header>
    <div className={surface.stack}>
      {vaults.length ? <CreateKeyForm vaults={vaults} />
        : <p className={surface.panel}><a className={surface.inlineLink} href="/">Create a vault</a> to generate its first key.</p>}
      <section id="connect-obsidian" className={surface.panel}>
        <h2>Connect Obsidian</h2>
        <ol className={surface.guide}>
          <li>Download the latest plugin from <a className={surface.inlineLink} href="https://github.com/laoshu133/loro-sync-hub/releases/latest">GitHub Releases</a> and follow the <a className={surface.inlineLink} href="/downloads/obsidian-sync-hub/setup.md">setup guide</a>.</li>
          <li>Select the vaults this device can access, then generate and copy its key.</li>
          <li>In the plugin, enter this server’s base URL and the device key. Select a vault and choose <strong>Apply connection</strong>.</li>
          <li>Use <strong>Open sync log</strong> to check synchronization.</li>
        </ol>
        <AgentSetup />
      </section>
      <section className={surface.panel}>
        <h2>Device keys</h2>
        {keys.length ? <ul className={styles.keys}>
          {keys.map((key) => {
            const selected = vaults.filter((vault) => scopes.some((scope) => scope.prefix === key.prefix && scope.id === vault.id));
            return <li key={key.prefix} className={styles.key}>
            <div>
              <strong>{key.name}</strong>
              <p className={surface.muted}>{selected.map(({ name }) => name).join(", ") || "No vault access"}</p>
              <dl className={styles.details}>
                <div><dt>Prefix</dt><dd><code>{key.prefix}</code></dd></div>
                <div><dt>Created</dt><dd>{formatDate(key.createdAt)}</dd></div>
                <div><dt>Last used</dt><dd>{key.lastUsedAt ? formatDate(key.lastUsedAt) : "Never"}</dd></div>
              </dl>
              {vaults.length > 0 && <EditKeyScope prefix={key.prefix} name={key.name} vaults={vaults} selected={selected.map(({ id }) => id)} />}
            </div>
            <form action={revokeApiKeyAction}>
              <input type="hidden" name="prefix" value={key.prefix} />
              <button className={surface.action} aria-label={`Revoke key for ${key.name}`}>Revoke</button>
            </form>
          </li>;
          })}
        </ul> : <p className={surface.muted}>No API keys yet.</p>}
      </section>
    </div>
  </section>;
}
