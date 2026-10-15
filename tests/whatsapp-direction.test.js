import { beforeEach, describe, expect, it, vi } from "vitest";

const executeMock = vi.fn();

vi.mock("../services/libs/db.js", () => ({
  default: { execute: executeMock, query: vi.fn() },
}));

const {
  normalizeWhatsAppTimestamp,
  toE164,
  resolveMessageDirection,
  processIncomingWhatsAppMessage,
} =
  await import("../services/libs/whatsappSync.js");

describe("normalizeWhatsAppTimestamp", () => {
  it("normaliza timestamps de WhatsApp en segundos a instantes UTC", () => {
    expect(normalizeWhatsAppTimestamp(1790878454).toISOString())
      .toBe("2026-10-01T18:14:14.000Z");
  });

  it("acepta timestamps en milisegundos y Long-like values", () => {
    const timestamp = 1790878454000;
    expect(normalizeWhatsAppTimestamp(timestamp).getTime()).toBe(timestamp);
    expect(
      normalizeWhatsAppTimestamp({ toNumber: () => 1790878454 }).getTime(),
    ).toBe(timestamp);
  });

  it("rechaza timestamps inválidos en lugar de convertirlos en una hora actual", () => {
    expect(normalizeWhatsAppTimestamp(undefined)).toBeNull();
    expect(normalizeWhatsAppTimestamp(0)).toBeNull();
    expect(normalizeWhatsAppTimestamp(Number.NaN)).toBeNull();
  });
});

describe("toE164", () => {
  it("normaliza JIDs PN a E.164 con '+'", () => {
    expect(toE164("573171391812@s.whatsapp.net")).toBe("+573171391812");
  });

  it("quita el sufijo de dispositivo", () => {
    expect(toE164("573171391812:10@s.whatsapp.net")).toBe("+573171391812");
    expect(toE164("573171391812:10")).toBe("+573171391812");
  });

  it("conserva el formato si ya viene E.164", () => {
    expect(toE164("+573171391812")).toBe("+573171391812");
    expect(toE164("573171391812")).toBe("+573171391812");
  });

  it("rechaza LIDs, grupos y estados", () => {
    expect(toE164("223630776610942@lid")).toBeNull();
    expect(toE164("120363000000000000@g.us")).toBeNull();
    expect(toE164("status@broadcast")).toBeNull();
  });

  it("rechaza entradas vacías o sin dígitos", () => {
    expect(toE164(null)).toBeNull();
    expect(toE164(undefined)).toBeNull();
    expect(toE164("")).toBeNull();
    expect(toE164("@s.whatsapp.net")).toBeNull();
  });
});

describe("resolveMessageDirection", () => {
  const CENTRAL = "+573171391812";
  const USER = "+573168396462";

  it("un fromMe de la sesión central hacia otro número NO es yo-a-yo", () => {
    const dir = resolveMessageDirection(true, CENTRAL, "573168396462@s.whatsapp.net");
    expect(dir).toEqual({
      isSelf: false,
      senderPhone: CENTRAL,
      receiverPhone: USER,
    });
  });

  it("un entrante en la sesión central invierte la dirección", () => {
    const dir = resolveMessageDirection(false, CENTRAL, "573168396462@s.whatsapp.net");
    expect(dir).toEqual({
      isSelf: false,
      senderPhone: USER,
      receiverPhone: CENTRAL,
    });
  });

  it("detecta el mensaje yo-a-yo real comparando números", () => {
    const dir = resolveMessageDirection(true, USER, "573168396462@s.whatsapp.net");
    expect(dir).toEqual({ isSelf: true, senderPhone: USER, receiverPhone: USER });
  });

  it("normaliza ambos lados antes de comparar", () => {
    const dir = resolveMessageDirection(true, "573171391812", "+573168396462");
    expect(dir.senderPhone).toBe(CENTRAL);
    expect(dir.receiverPhone).toBe(USER);
  });

  it("devuelve null si falta el número real (LID sin resolver o vacío)", () => {
    expect(resolveMessageDirection(true, CENTRAL, "223630776610942@lid")).toBeNull();
    expect(resolveMessageDirection(true, CENTRAL, null)).toBeNull();
    expect(resolveMessageDirection(true, null, "573168396462@s.whatsapp.net")).toBeNull();
  });
});

describe("processIncomingWhatsAppMessage", () => {
  const CENTRAL = "+573171391812";
  const USER = "+573168396462";

  const sock = { onWhatsApp: vi.fn(async () => ({ exists: false })) };

  const captured = () => {
    const insert = executeMock.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO Messages"),
    );
    return insert ? insert[1] : null;
  };

  beforeEach(() => {
    executeMock.mockReset();
    executeMock.mockImplementation(async (sql) => {
      const q = String(sql);
      if (q.startsWith("SELECT")) return [[]];
      if (q.includes("INSERT INTO Messages")) return [{ affectedRows: 1, insertId: 7 }];
      return { affectedRows: 1 };
    });
    global.io = { to: vi.fn(() => ({ emit: vi.fn() })) };
  });

  it("guarda un fromMe de la sesión central con la dirección correcta y en E.164", async () => {
    const emit = vi.fn();
    global.io.to.mockReturnValue({ emit });
    const result = await processIncomingWhatsAppMessage(
      {
        key: {
          id: "AC509340BB3FC461EA190674B1B5AA64",
          fromMe: true,
          remoteJid: "573168396462@s.whatsapp.net",
        },
        message: { conversation: "Hut" },
        messageTimestamp: 1790878454,
        pushName: "Karen Lopez",
      },
      sock,
      CENTRAL,
    );

    expect(result.success).toBe(true);
    expect(captured()).toEqual([
      CENTRAL,
      USER,
      "Hut",
      "text",
      null,
      null,
      null,
      null,
      "AC509340BB3FC461EA190674B1B5AA64",
      "AC509340BB3FC461EA190674B1B5AA64",
      expect.any(Date),
    ]);
    expect(captured().at(-1).toISOString()).toBe("2026-10-01T18:14:14.000Z");
    expect(global.io.to).toHaveBeenCalledWith(USER);
    expect(emit).toHaveBeenCalledWith(
      "receive_message",
      expect.objectContaining({
        createdAt: "2026-10-01T18:14:14.000Z",
      }),
    );
  });

  it("rechaza timestamps inválidos sin guardarlos ni sustituirlos por la hora actual", async () => {
    const result = await processIncomingWhatsAppMessage(
      {
        key: {
          id: "invalid-timestamp",
          fromMe: true,
          remoteJid: `${USER.slice(1)}@s.whatsapp.net`,
        },
        message: { conversation: "No guardar" },
        messageTimestamp: "invalid",
      },
      sock,
      CENTRAL,
    );

    expect(result).toEqual({ success: false, reason: "invalid_timestamp" });
    expect(executeMock).not.toHaveBeenCalled();
    expect(global.io.to).not.toHaveBeenCalled();
  });

  it("no descarta el saliente aunque fromMe sea true", async () => {
    const result = await processIncomingWhatsAppMessage(
      { key: { id: "x1", fromMe: true, remoteJid: "573168396462@s.whatsapp.net" },
        message: { conversation: "hola" }, messageTimestamp: 1790878454, pushName: "K" },
      sock,
      CENTRAL,
    );
    expect(result.reason).not.toBe("own_message");
  });

  it("un mensaje yo-a-yo real se conserva con sender = receiver", async () => {
    const result = await processIncomingWhatsAppMessage(
      { key: { id: "x2", fromMe: true, remoteJid: "573168396462@s.whatsapp.net" },
        message: { conversation: "nota" }, messageTimestamp: 1790878454, pushName: "K" },
      sock,
      USER,
    );
    expect(result.success).toBe(true);
    expect(result.senderPhone).toBe(USER);
    expect(result.receiverPhone).toBe(USER);
    expect(captured()[0]).toBe(USER);
    expect(captured()[1]).toBe(USER);
  });

  it("descarta el mensaje si el número real no se pudo resolver (LID)", async () => {
    const result = await processIncomingWhatsAppMessage(
      { key: { id: "x3", fromMe: true, remoteJid: "223630776610942@lid" },
        message: { conversation: "x" }, messageTimestamp: 1790878454, pushName: "K" },
      sock,
      CENTRAL,
    );
    expect(result.success).toBe(false);
    expect(result.reason).toBe("unresolved_jid");
  });

  it("no usa el pushName propio como nombre del contacto en mensajes salientes", async () => {
    await processIncomingWhatsAppMessage(
      { key: { id: "x4", fromMe: true, remoteJid: "573168396462@s.whatsapp.net" },
        message: { conversation: "hola" }, messageTimestamp: 1790878454, pushName: "Karen Lopez" },
      sock,
      CENTRAL,
    );
    const contactInsert = executeMock.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO Contacts"),
    );
    expect(contactInsert[1][2]).not.toBe("Karen Lopez");
  });

  it("no guarda ni retransmite el eco de WhatsApp ya asociado al mensaje interno", async () => {
    executeMock.mockImplementation(async (sql) => {
      const query = String(sql);
      if (query.includes("whatsapp_message_id = ?")) {
        return [[{ id: 42 }]];
      }
      if (query.startsWith("SELECT")) return [[]];
      if (query.includes("INSERT INTO Contacts")) return [{ affectedRows: 1 }];
      if (query.includes("INSERT INTO Messages")) {
        return [{ affectedRows: 1, insertId: 99 }];
      }
      return { affectedRows: 1 };
    });
    const room = { emit: vi.fn() };
    global.io = { to: vi.fn(() => room) };

    const result = await processIncomingWhatsAppMessage(
      {
        key: {
          id: "wa-message-already-sent",
          fromMe: false,
          remoteJid: `${CENTRAL.slice(1)}@s.whatsapp.net`,
        },
        message: { conversation: "Mensaje sincronizado una vez" },
        messageTimestamp: 1790878454,
        pushName: "Karen Lopez",
      },
      sock,
      USER,
    );

    expect(result).toEqual({
      success: true,
      reason: "duplicate",
      id: 42,
    });
    expect(executeMock).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO Messages"),
      expect.anything(),
    );
    expect(global.io.to).not.toHaveBeenCalled();
  });

  it("conserva mensajes separados aunque tengan el mismo texto", async () => {
    const first = await processIncomingWhatsAppMessage(
      {
        key: {
          id: "wa-message-duplicate-text-1",
          fromMe: true,
          remoteJid: `${USER.slice(1)}@s.whatsapp.net`,
        },
        message: { conversation: "Hola" },
        messageTimestamp: 1790878454,
        pushName: "Karen Lopez",
      },
      sock,
      CENTRAL,
    );
    const second = await processIncomingWhatsAppMessage(
      {
        key: {
          id: "wa-message-duplicate-text-2",
          fromMe: true,
          remoteJid: `${USER.slice(1)}@s.whatsapp.net`,
        },
        message: { conversation: "Hola" },
        messageTimestamp: 1790878455,
        pushName: "Karen Lopez",
      },
      sock,
      CENTRAL,
    );

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(
      executeMock.mock.calls.filter(([sql]) =>
        String(sql).includes("INSERT INTO Messages"),
      ),
    ).toHaveLength(2);
  });
});
