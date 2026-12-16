import esbuild from "esbuild";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

export function pluginBuildOptions(production) {
  const wasm = readFileSync(new URL(import.meta.resolve("loro-crdt/web/loro_wasm_bg.wasm")));
  const wasmGzip = gzipSync(wasm, { level: 9 }).toString("base64");
  return {
    absWorkingDir: fileURLToPath(new URL("./", import.meta.url)),
    entryPoints: ["src/main.ts"],
    bundle: true,
    external: ["obsidian", "electron", "@codemirror/state", "@codemirror/view", ...builtinModules],
    format: "cjs",
    target: "es2022",
    sourcemap: production ? false : "inline",
    outfile: "main.js",
    minify: production,
    treeShaking: true,
    define: { LORO_WASM_GZIP_BASE64: JSON.stringify(wasmGzip) },
    plugins: [{
      name: "portable-loro",
      setup(build) {
        build.onResolve({ filter: /^\.\/runtime\.js$/ }, (args) => ({
          path: path.resolve(args.resolveDir, "runtime-plugin.ts"),
        }));
        build.onLoad({ filter: /[/\\]loro-crdt[/\\]web[/\\]loro_wasm\.js$/ }, ({ path: sourcePath }) => {
          const source = readFileSync(sourcePath, "utf8");
          const dynamicGlobalLookup = "const ret = new Function(getStringFromWasm0(arg0, arg1));";
          if (source.split(dynamicGlobalLookup).length !== 2) {
            throw new Error("Review the Loro WebAssembly global lookup before updating loro-crdt.");
          }
          // wasm-bindgen falls back to constructing a function with the body "return this".
          // Supply that specific operation without evaluating a string.
          const contents = source.replace(dynamicGlobalLookup, `
            if (getStringFromWasm0(arg0, arg1) !== "return this") {
                throw new Error("Unexpected Loro global lookup");
            }
            const ret = () => globalThis;`);
          return { contents };
        });
      },
    }],
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const production = process.argv[2] === "production";
  const context = await esbuild.context(pluginBuildOptions(production));
  if (production) {
    try {
      await context.rebuild();
    } finally {
      await context.dispose();
    }
  } else {
    await context.watch();
  }
}
