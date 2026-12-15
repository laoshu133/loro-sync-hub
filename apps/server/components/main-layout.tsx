"use client";

import { useEffect, useState } from "react";
import { LogOut, Settings } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { logoutAction } from "@/lib/actions";
import { vaultNameFromPathname } from "@/lib/web/document-route";
import { readRaw, writeRaw } from "@/web/store/storage";
import { VaultRibbon, VaultRibbonContext, type VaultEditorControls } from "./vault-ribbon";
import { BrandLogo } from "./brand-logo";
import styles from "./main-layout.module.css";

const settingsPaths = new Set(["/settings", "/keys", "/users"]);

export function MainLayout({ children, username, vaultIds }: {
  children: React.ReactNode;
  username: string;
  vaultIds: string[];
}) {
  const path = usePathname();
  const inSettings = settingsPaths.has(path);
  const currentId = vaultNameFromPathname(path);
  const routeVaultId = vaultIds.includes(currentId) ? currentId : null;
  const storageKey = `sync-hub:last-open-vault:${username}`;
  const [remembered, setRemembered] = useState<string | null>(null);
  const [editor, setEditor] = useState<VaultEditorControls | null>(null);
  const editorId = editor?.vaultId;
  const selectedId = routeVaultId ?? (remembered && vaultIds.includes(remembered) ? remembered : null);
  const ShellLink = routeVaultId ? "a" : Link;

  useEffect(() => {
    const readRemembered = () => setRemembered(readRaw(storageKey));
    readRemembered();
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) readRemembered();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", readRemembered);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", readRemembered);
    };
  }, [storageKey]);

  useEffect(() => {
    if (!editorId || editorId !== routeVaultId) return;
    const rememberEditor = () => {
      writeRaw(storageKey, editorId);
      setRemembered(editorId);
    };
    rememberEditor();
    window.addEventListener("pageshow", rememberEditor);
    return () => window.removeEventListener("pageshow", rememberEditor);
  }, [editorId, routeVaultId, storageKey]);

  return (
    <div className={styles.layout}>
      <nav className={styles.navigation} aria-label="Workspace">
        <div className={styles.top}>
          <ShellLink className={styles.control} href="/" title="Vaults" aria-label="Loro Sync Hub home" aria-current={path === "/" ? "page" : undefined}>
            <BrandLogo />
          </ShellLink>
          {selectedId && <VaultRibbon vaultId={selectedId} editor={editor?.vaultId === routeVaultId ? editor : null} />}
        </div>
        <div className={styles.bottom}>
          <ShellLink className={styles.control} href="/settings" title="Settings" aria-label="Settings"
            aria-current={inSettings ? "true" : undefined}>
            <Settings size={20} />
          </ShellLink>
          <form action={logoutAction}>
            <button type="submit" className={styles.control} title="Sign out" aria-label="Sign out">
              <LogOut size={19} />
            </button>
          </form>
        </div>
      </nav>
      <VaultRibbonContext.Provider value={setEditor}>
        <main className={styles.content} id="main-content">{children}</main>
      </VaultRibbonContext.Provider>
    </div>
  );
}
