import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import esbuild from "esbuild";
import { beforeAll, expect, it, vi } from "vitest";
import { pluginBuildOptions } from "../esbuild.config.mjs";
import * as obsidian from "./obsidian";

let bundle;
const manifest = JSON.parse(readFileSync(new URL("../../../manifest.json", import.meta.url), "utf8"));

beforeAll(async () => {
  const { outputFiles } = await esbuild.build({ ...pluginBuildOptions(true), write: false });
  expect(outputFiles).toHaveLength(1);
  expect(outputFiles[0].path).toMatch(/\/main\.js$/);
  expect(outputFiles[0].contents.byteLength).toBeLessThan(1.7 * 1024 ** 2);
  bundle = outputFiles[0].text;
  expect(bundle).not.toMatch(/\b(?:new\s+Function|eval)\s*\(/);
});

it.each([["WebView", DecompressionStream], ["WebView without DecompressionStream", undefined]])(
  "initializes the compressed bundle and exchanges Loro snapshots and updates in %s",
  async (_host, decompress) => {
    const module = { exports: {} };
    const require = vi.fn((id) => {
      if (id === "obsidian") return obsidian;
      throw new Error(`Unexpected module in the plugin bundle: ${id}`);
    }, { codeGeneration: { strings: false, wasm: true } });
    runInNewContext(bundle, {
      module, require, atob, btoa, Blob, Response, TextDecoder, TextEncoder, crypto, DecompressionStream: decompress,
    });
    const Plugin = module.exports.default;
    const first = new Plugin();
    Object.assign(first, {
      app: { workspace: { onLayoutReady() {} }, vault: { configDir: ".obsidian" } },
      manifest,
      loadData: async () => null,
      addStatusBarItem: () => ({ setText() {} }),
      addSettingTab() {},
      addCommand() {},
      registerView() {},
    });
    await first.onload();
    const documents = first.documents;
    documents.observe("note.md", "base");
    const snapshot = documents.snapshot("note.md");
    documents.markSynchronized("note.md");

    documents.observe("note.md", "base plus local");
    const event = documents.exportEvent({ eventId: "one", deviceId: "device", sequence: 1, operation: "upsert", path: "note.md" });
    const replica = new documents.constructor();
    replica.restoreSnapshot("note.md", snapshot);
    expect(replica.text("note.md")).toBe("base");
    replica.import("note.md", event.payload);
    expect(replica.text("note.md")).toBe("base plus local");
    documents.clear();
    replica.clear();
    expect(require.mock.calls.flat().filter((id) => id !== "obsidian")).toEqual([]);
  },
);
