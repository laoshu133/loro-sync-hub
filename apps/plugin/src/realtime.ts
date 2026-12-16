import { configObject } from "@sync-hub/protocol";
import { isOffline } from "./sync-timing";

export class RealtimeConnection {
  private socket?: WebSocket;
  private stopped = false;
  private connecting = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private disconnected = false;

  constructor(
    private readonly url: string,
    private readonly onChange: () => void,
    private readonly ticket: () => Promise<string>,
    private readonly log: (level: "info" | "error", message: string) => void,
    private readonly onStatus: (connected: boolean) => void,
  ) {}

  get isConnected(): boolean {
    return !!this.socket && this.socket.readyState === WebSocket.OPEN;
  }

  pause(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  stop(): void {
    this.stopped = true;
    this.pause();
  }

  connect(): void {
    if (this.stopped || isOffline() || this.socket || this.connecting || this.retryTimer) return;
    this.connecting = true;
    void this.ticket().then((ticket) => {
      if (this.stopped || isOffline()) return;
      const socket = new WebSocket(this.url, `sync-hub.${ticket}`);
      this.socket = socket;
      socket.onopen = () => {
        if (this.socket !== socket) return;
        this.onStatus(true);
        this.recoveryTimer = setTimeout(() => {
          this.recoveryTimer = undefined;
          this.attempts = 0;
          if (this.disconnected) this.log("info", "Realtime notifications reconnected.");
          this.disconnected = false;
        }, 5000);
      };
      socket.onmessage = (message) => {
        const data: unknown = message.data;
        if (this.socket !== socket || typeof data !== "string") return;
        try {
          if (configObject(JSON.parse(data))?.type === "changed") this.onChange();
        } catch { /* Invalid notifications are ignored; HTTP remains authoritative. */ }
      };
      socket.onclose = (event) => {
        if (this.socket !== socket) return;
        this.pause();
        this.onStatus(false);
        this.retry(`Realtime notifications disconnected (WebSocket code ${event.code}). Retrying.`);
      };
    }).catch(() => {
      this.retry("Could not connect to realtime notifications. Retrying.");
    }).finally(() => {
      this.connecting = false;
    });
  }

  private retry(message: string) {
    if (this.stopped || isOffline()) return;
    if (!this.disconnected) this.log("error", message);
    this.disconnected = true;
    const delay = Math.min(60_000, 500 * 2 ** Math.min(this.attempts++, 7) * (1 + Math.random() * 0.2));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connect();
    }, delay);
  }
}
