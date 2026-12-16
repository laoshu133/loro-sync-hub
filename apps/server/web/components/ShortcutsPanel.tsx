import { useEffect, useState, type FormEvent } from 'react';
import { Bookmark, Copy, Trash2 } from 'lucide-react';
import SidebarHeader from './SidebarHeader';
import ObsidianBookmarks from './ObsidianBookmarks';
import { currentSyncHubVault, shortcutsApi, type ShortcutKind, type VaultShortcut } from '../api';
import { useStore } from '../store';
import { fileName } from '../paths';
import { copyText } from '../clipboard';
import styles from './ShortcutsPanel.module.css';

function linkUrl(code: string) {
  return `/go/${currentSyncHubVault()}/${encodeURIComponent(code)}`;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export default function ShortcutsPanel({ kind }: { kind: ShortcutKind }) {
  const activeTab = useStore((state) => state.activeTab);
  const tree = useStore((state) => state.tree);
  const openFile = useStore((state) => state.openFile);
  const [items, setItems] = useState<VaultShortcut[] | null>(null);
  const [path, setPath] = useState('');
  const [code, setCode] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const bookmarks = kind === 'bookmark';

  useEffect(() => {
    let disposed = false;
    void shortcutsApi.list(kind).then(
      (result) => { if (!disposed) setItems(result); },
      (reason) => { if (!disposed) setError(errorText(reason)); },
    );
    return () => { disposed = true; };
  }, [kind]);

  const update = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action();
      setItems(await shortcutsApi.list(kind));
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  const addLink = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void update(async () => {
      await shortcutsApi.create('link', path, code);
      setPath('');
      setCode('');
    });
  };

  const copyLink = async (anchor: HTMLAnchorElement) => {
    const copied = await copyText(anchor.href);
    setNotice(copied ? 'Link copied' : 'Use the link menu to copy its address');
  };

  return <>
    <SidebarHeader title={bookmarks ? 'Bookmarks' : 'Short links'} />
    <div className={styles.panel}>
      {bookmarks && <ObsidianBookmarks />}
      {bookmarks ? (
        <button type="button" className={styles.action} disabled={!activeTab || busy}
          onClick={() => { if (activeTab) void update(() => shortcutsApi.create('bookmark', activeTab)); }}>
          <Bookmark size={15} /> Bookmark open file in Web
        </button>
      ) : (
        <form className={styles.form} onSubmit={addLink}>
          <label>Vault file
            <select value={path} onChange={(event) => setPath(event.target.value)} required>
              <option value="">Select a file</option>
              {tree.filter(({ type }) => type !== 'folder').map((file) => <option key={file.path}>{file.path}</option>)}
            </select>
          </label>
          <label><span>Short code <span className={styles.muted}>(optional)</span></span>
            <input value={code} onChange={(event) => setCode(event.target.value)} maxLength={63} placeholder="meeting-notes" />
          </label>
          <button type="submit" className={styles.action} disabled={busy}>Create short link</button>
        </form>
      )}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {items?.length === 0 && <p className={styles.empty}>{bookmarks ? 'No Web bookmarks yet' : 'No short links yet'}</p>}
      {!!items?.length && <ul className={styles.list}>
        {items?.map((item) => {
          const missing = !tree.some((file) => file.path === item.path);
          return <li className={styles.row} key={item.id}>
            <div>
              {bookmarks ? (
                <button type="button" className={styles.item} disabled={missing}
                  onClick={() => openFile(item.path, fileName(item.path))}>{fileName(item.path)}</button>
              ) : <a className={styles.item} href={linkUrl(item.id)}>/{item.id}</a>}
              <p className={styles.muted}>{missing ? 'Missing file · ' : ''}{item.path}</p>
            </div>
            {!bookmarks && <button className="icon-btn" type="button" aria-label={`Copy link ${item.id}`} title="Copy link"
              onClick={(event) => {
                const anchor = event.currentTarget.parentElement?.querySelector('a');
                if (anchor) void copyLink(anchor);
              }}><Copy size={15} /></button>}
            <button className="icon-btn" type="button" aria-label={`Remove ${bookmarks ? fileName(item.path) : item.id}`} title="Remove"
              disabled={busy} onClick={() => void update(() => shortcutsApi.remove(kind, item.id))}><Trash2 size={15} /></button>
          </li>;
        })}
      </ul>}
    </div>
  </>;
}
