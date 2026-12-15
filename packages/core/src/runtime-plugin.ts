import { initSync } from "loro-crdt/web";
import { gunzipSync } from "fflate";
export { LoroDoc, VersionVector } from "loro-crdt/web";

declare const LORO_WASM_GZIP_BASE64: string;
let ready: Promise<void> | undefined;

async function initializeLoro() {
  const base64 = atob(LORO_WASM_GZIP_BASE64);
  const compressed = new Uint8Array(base64.length);
  for (let index = 0; index < base64.length; index++) compressed[index] = base64.charCodeAt(index);
  if (typeof DecompressionStream === "function") {
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
    initSync({ module: await new Response(stream).arrayBuffer() });
  } else {
    initSync({ module: gunzipSync(compressed) });
  }
}

export function ensureLoroReady() {
  return ready ??= initializeLoro().catch((error) => {
    ready = undefined;
    throw error;
  });
}
