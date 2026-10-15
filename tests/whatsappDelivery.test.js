import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { sendAndWaitForMessageAck } from "../services/libs/whatsappDelivery.js";

function createSocket(sendMessage) {
  const ev = new EventEmitter();
  return {
    ev,
    sendMessage: (...args) => sendMessage(ev, ...args),
  };
}

describe("WhatsApp message acknowledgements", () => {
  it("captures delivery emitted before sendMessage resolves", async () => {
    const result = { key: { id: "message-1" } };
    const socket = createSocket((ev) => {
      ev.emit("messages.update", [
        { key: { id: "message-1" }, update: { status: 3 } },
      ]);
      return Promise.resolve(result);
    });

    await expect(
      sendAndWaitForMessageAck(socket, "123@s.whatsapp.net", "Hola", 100),
    ).resolves.toEqual({ result, status: 3 });
    expect(socket.ev.listenerCount("messages.update")).toBe(0);
  });

  it("keeps server acceptance distinct from recipient delivery", async () => {
    vi.useFakeTimers();
    const result = { key: { id: "message-2" } };
    const socket = createSocket((ev) => {
      queueMicrotask(() => {
        ev.emit("messages.update", [
          { key: { id: "message-2" }, update: { status: 2 } },
        ]);
      });
      return Promise.resolve(result);
    });

    try {
      const pending = sendAndWaitForMessageAck(
        socket,
        "123@s.whatsapp.net",
        "Hola",
        1000,
      );
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pending).resolves.toEqual({ result, status: 2 });
      expect(socket.ev.listenerCount("messages.update")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
