import { createServer } from "node:http";
import next from "next";
import { attachRealtimeSync } from "./dist/realtime.js";
import { runRetention } from "./dist/retention.js";
import { initializeExistingAccounts, migrate } from "./dist/migrate.js";

const dev = process.env.NODE_ENV !== "production";
const port = Number(process.env.PORT || 3000);
// Next installs its own upgrade listener when it handles its first HTTP request.
const nextUpgrades = createServer();
const app = next({ dev, webpack: dev, httpServer: nextUpgrades });
const handle = app.getRequestHandler();

await app.prepare();
await migrate();
await initializeExistingAccounts();
const server = createServer((req, res) => handle(req, res));
const handleRealtime = attachRealtimeSync(server);
server.on("upgrade", (request, socket, head) => {
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  if (pathname === "/api/v1/realtime") {
    handleRealtime(request, socket, head);
  } else if (!nextUpgrades.emit("upgrade", request, socket, head)) {
    socket.destroy();
  }
});
const retentionTimer = setInterval(() => void runRetention().catch(console.error), 60 * 60 * 1000);
retentionTimer.unref();
server.listen(port, "0.0.0.0", () => {
  console.log(`Loro Sync Hub listening on http://0.0.0.0:${port}`);
});
