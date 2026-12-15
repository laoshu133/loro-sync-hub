"use client";

import { useState } from "react";
import surface from "@/components/surface.module.css";
import styles from "./keys.module.css";

const guidePath = "/downloads/obsidian-sync-hub/setup.md";

function agentPrompt(origin: string) {
  return `Install and connect Loro Sync Hub for my local Obsidian vault. Follow the setup guide at ${origin}${guidePath} using ${origin} as the server URL. I will provide the local vault path and a device API key. Use the remote vault I specify, or select it if the key has access to exactly one. Verify the connection in the Obsidian sync log.`;
}

export function AgentSetup() {
  const [prompt, setPrompt] = useState("");
  const [copied, setCopied] = useState(false);

  async function copyInstructions() {
    const text = agentPrompt(window.location.origin);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setPrompt("");
    } catch {
      setCopied(false);
      setPrompt(text);
    }
  }

  return <div className={styles.agentSetup}>
    <h3>Set up with an agent</h3>
    <p className={surface.muted}>Give your agent these instructions, your local vault path, and a device API key.</p>
    <button type="button" className={surface.action} onClick={() => void copyInstructions()}>
      Copy agent instructions
    </button>
    <span className={surface.muted} role="status">{copied ? "Copied." : ""}</span>
    {prompt && <textarea className={styles.agentPrompt} readOnly value={prompt} aria-label="Agent instructions"
      onFocus={(event) => event.currentTarget.select()} />}
  </div>;
}
