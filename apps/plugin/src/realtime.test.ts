import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RealtimeConnection } from "./realtime";
import { pollDelay } from "./sync-timing";

class Socket {
  static readonly OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  send = vi.fn();
  close = vi.fn(() => { this.readyState = 3; });

  constructor() {
    Socket.instances.push(this);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("navigator", { onLine: true });
  Socket.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("exposes actual open state and signals a catch-up on open or disconnect", async () => {
  const onStatus = vi.fn();
  const onChange = vi.fn();
  const connection = new RealtimeConnection("wss://example.test", onChange, async () => "ticket", vi.fn(), onStatus);
  connection.connect();
  await vi.advanceTimersByTimeAsync(0);
  expect(connection.isConnected).toBe(false);
  const socket = Socket.instances[0]!;
  socket.readyState = Socket.OPEN;
  socket.onopen?.();
  expect(connection.isConnected).toBe(true);
  expect(onStatus).toHaveBeenLastCalledWith(true);
  socket.onmessage?.({ data: "null" });
  socket.onmessage?.({ data: "not json" });
  expect(onChange).not.toHaveBeenCalled();
  socket.onmessage?.({ data: '{"type":"changed"}' });
  expect(onChange).toHaveBeenCalledOnce();
  expect(socket.send).not.toHaveBeenCalled();

  socket.onclose?.({ code: 1006 });
  expect(connection.isConnected).toBe(false);
  expect(onStatus).toHaveBeenLastCalledWith(false);
  connection.stop();
});

it("backs off with jitter up to 60 seconds and pauses retries offline", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const ticket = vi.fn(async () => { throw new Error("unavailable"); });
  const connection = new RealtimeConnection("wss://example.test", vi.fn(), ticket, vi.fn(), vi.fn());
  connection.connect();
  await vi.advanceTimersByTimeAsync(549);
  expect(ticket).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(ticket).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1099);
  expect(ticket).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(ticket).toHaveBeenCalledTimes(3);

  for (const delay of [2200, 4400, 8800, 17600, 35200]) await vi.advanceTimersByTimeAsync(delay);
  expect(ticket).toHaveBeenCalledTimes(8);
  await vi.advanceTimersByTimeAsync(59_999);
  expect(ticket).toHaveBeenCalledTimes(8);
  await vi.advanceTimersByTimeAsync(1);
  expect(ticket).toHaveBeenCalledTimes(9);

  vi.stubGlobal("navigator", { onLine: false });
  connection.pause();
  connection.connect();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(ticket).toHaveBeenCalledTimes(9);
  vi.stubGlobal("navigator", { onLine: true });
  connection.connect();
  await vi.advanceTimersByTimeAsync(0);
  expect(ticket).toHaveBeenCalledTimes(10);
  connection.stop();
});

it("uses normal HTTP fallback, a minute with WS online, and five minutes in background", () => {
  expect(pollDelay(5000, false, false)).toBe(5000);
  expect(pollDelay(5000, true, false)).toBe(60_000);
  expect(pollDelay(120_000, true, false)).toBe(120_000);
  expect(pollDelay(5000, false, true)).toBe(300_000);
  expect(pollDelay(60_000, true, true)).toBe(300_000);
});
