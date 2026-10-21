import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  executeMock,
  decodeTokenMock,
  sendWhatsAppMock,
  setProcessorMock,
  uploadImagesMock,
} =
  vi.hoisted(() => ({
    executeMock: vi.fn(),
    decodeTokenMock: vi.fn(),
    sendWhatsAppMock: vi.fn(),
    setProcessorMock: vi.fn(),
    uploadImagesMock: vi.fn(),
  }));

vi.mock("../services/libs/db.js", () => ({
  default: { execute: executeMock, query: vi.fn() },
}));

vi.mock("../services/libs/jwt.js", () => ({
  decodeToken: decodeTokenMock,
}));

vi.mock("../services/utils/cloudinaryUpload.js", () => ({
  uploadImages: uploadImagesMock,
  uploadAudio: vi.fn(),
  uploadFile: vi.fn(),
}));

vi.mock("../services/libs/userWhatsAppManager.js", () => ({
  normalizePhoneNumber: (phone) => phone,
  sendUserWhatsAppMessage: sendWhatsAppMock,
  setUserWhatsAppDeliveryProcessor: setProcessorMock,
}));

const { registerSocketEvents } = await import("../services/socket/socketEvents.js");

const SENDER_PHONE = "+573001234567";
const RECEIVER_PHONE = "+573109876543";

function createSocket() {
  const handlers = new Map();
  return {
    id: "socket-1",
    handshake: { auth: { token: "valid-token" } },
    user: null,
    phone: null,
    emit: vi.fn(),
    join: vi.fn(),
    on: vi.fn((event, handler) => handlers.set(event, handler)),
    trigger(event, payload) {
      return handlers.get(event)?.(payload);
    },
  };
}

async function connectSocket(socket, io) {
  await new Promise((resolve, reject) => {
    socket.authMiddleware(socket, (error) =>
      error ? reject(error) : resolve(),
    );
  });
  io.handlers.get("connection")(socket);
  await socket.trigger("join", SENDER_PHONE);
}

function createIo(socket) {
  const rooms = new Map();
  const handlers = new Map();
  const roomFor = (name) => {
    if (!rooms.has(name)) rooms.set(name, { emit: vi.fn() });
    return rooms.get(name);
  };
  return {
    handlers,
    use: vi.fn((middleware) => {
      socket.authMiddleware = middleware;
    }),
    on: vi.fn((event, handler) => handlers.set(event, handler)),
    emit: vi.fn(),
    to: vi.fn(roomFor),
    sockets: { sockets: new Map() },
    roomFor,
  };
}

describe("WhatsApp delivery outbox", () => {
  let outboxStatus;
  let deliveryRow;
  let providerMessageId;
  let contactIsBlocked;

  beforeEach(() => {
    vi.clearAllMocks();
    outboxStatus = "not_required";
    providerMessageId = null;
    contactIsBlocked = false;
    deliveryRow = {
      id: 41,
      sender_phone: SENDER_PHONE,
      receiver_phone: RECEIVER_PHONE,
      text: "Primer mensaje después del cambio",
      type: "text",
      audio: null,
      files: null,
      images: null,
    };
    decodeTokenMock.mockReturnValue({ id: 12, phone: SENDER_PHONE });
    executeMock.mockImplementation(async (sql, params) => {
      if (sql.includes("FROM UserBlocks")) {
        return [contactIsBlocked ? [{ id: 1 }] : []];
      }
      if (sql.includes("SELECT group_id FROM GroupMembers")) return [[]];
      if (sql.includes("INSERT INTO Messages")) {
        outboxStatus = params[8];
        return [{ insertId: deliveryRow.id, affectedRows: 1 }];
      }
      if (sql.includes("SELECT whatsapp_delivery_status")) {
        return [[{
          whatsapp_delivery_status: outboxStatus,
          whatsapp_delivery_error: null,
          whatsapp_message_id: providerMessageId,
        }]];
      }
      if (sql.includes("SELECT m.id, m.sender_phone")) {
        return [outboxStatus === "pending" ? [deliveryRow] : []];
      }
      if (sql.includes("SET whatsapp_delivery_status = 'sending'")) {
        if (outboxStatus !== "pending") return [{ affectedRows: 0 }];
        outboxStatus = "sending";
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("SET whatsapp_delivery_status = 'sent'")) {
        outboxStatus = "sent";
        providerMessageId = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("SET whatsapp_delivery_status = ?")) {
        outboxStatus = params[0];
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected query in test: ${sql}`);
    });
  });

  async function setup() {
    const socket = createSocket();
    const io = createIo(socket);
    registerSocketEvents(io);
    await connectSocket(socket, io);
    return { io, socket };
  }

  async function sendFirstMessage(socket) {
    await socket.trigger("send_message", {
      senderPhone: SENDER_PHONE,
      receiverPhone: RECEIVER_PHONE,
      text: deliveryRow.text,
      clientMessageId: "client-message-41",
    });
  }

  it("marks an immediately accepted first send as delivered to WhatsApp", async () => {
    const { io, socket } = await setup();
    sendWhatsAppMock.mockResolvedValue({ key: { id: "wa-message-41" } });

    await sendFirstMessage(socket);

    expect(outboxStatus).toBe("sent");
    expect(sendWhatsAppMock).toHaveBeenCalledWith(
      String(socket.user.id),
      RECEIVER_PHONE,
      expect.objectContaining({ text: deliveryRow.text }),
      SENDER_PHONE,
    );
    expect(io.roomFor(`user:${socket.user.id}`).emit).toHaveBeenCalledWith(
      "whatsapp_delivery_status",
      expect.objectContaining({ messageId: deliveryRow.id, status: "sent" }),
    );
    expect(providerMessageId).toBe("wa-message-41");
    expect(socket.emit).toHaveBeenCalledWith(
      "message_sent",
      expect.objectContaining({
        id: deliveryRow.id,
        whatsappMessageId: "wa-message-41",
        whatsappDeliveryStatus: "sent",
      }),
    );
  });

  it("does not send messages to a user blocked by either account", async () => {
    const { socket } = await setup();
    contactIsBlocked = true;

    await sendFirstMessage(socket);

    expect(executeMock).not.toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO Messages"),
      expect.anything(),
    );
    expect(socket.emit).toHaveBeenCalledWith("message_error", {
      error: "No puedes enviar mensajes a este contacto.",
    });
  });

  it("persists an image and delivers its uploaded URL to WhatsApp", async () => {
    const { socket } = await setup();
    const uploadedImage = "https://res.cloudinary.com/test/image/upload/photo.jpg";
    deliveryRow.type = "image";
    deliveryRow.images = JSON.stringify([uploadedImage]);
    uploadImagesMock.mockResolvedValue([uploadedImage]);
    sendWhatsAppMock.mockResolvedValue({ key: { id: "wa-image-41" } });

    await socket.trigger("send_message", {
      senderPhone: SENDER_PHONE,
      receiverPhone: RECEIVER_PHONE,
      text: "",
      type: "image",
      images: ["data:image/jpeg;base64,aW1hZ2U="],
      clientMessageId: "client-image-41",
    });

    const insertCall = executeMock.mock.calls.find(([sql]) =>
      sql.includes("INSERT INTO Messages"),
    );
    expect(insertCall[0]).toContain("whatsapp_delivery_status, images");
    expect(insertCall[1][8]).toBe("pending");
    expect(insertCall[1][9]).toBe(JSON.stringify([uploadedImage]));
    expect(sendWhatsAppMock).toHaveBeenCalledWith(
      String(socket.user.id),
      RECEIVER_PHONE,
      expect.objectContaining({
        type: "image",
        images: [uploadedImage],
      }),
      SENDER_PHONE,
    );
    expect(outboxStatus).toBe("sent");
  });

  it("retries the first send after WhatsApp reconnects and does not resend once accepted", async () => {
    const { io, socket } = await setup();
    const notReady = Object.assign(
      new Error("WhatsApp perdió la conexión"),
      { code: "WHATSAPP_NOT_READY" },
    );
    sendWhatsAppMock.mockRejectedValueOnce(notReady).mockResolvedValueOnce({
      key: { id: "wa-message-41" },
    });

    await sendFirstMessage(socket);
    expect(outboxStatus).toBe("pending");
    expect(io.roomFor(`user:${socket.user.id}`).emit).toHaveBeenCalledWith(
      "whatsapp_delivery_status",
      expect.objectContaining({ messageId: deliveryRow.id, status: "pending" }),
    );

    const processOnReconnect = setProcessorMock.mock.calls.at(-1)[0];
    await processOnReconnect(String(socket.user.id));
    expect(outboxStatus).toBe("sent");
    expect(sendWhatsAppMock).toHaveBeenCalledTimes(2);
    expect(sendWhatsAppMock).toHaveBeenLastCalledWith(
      String(socket.user.id),
      RECEIVER_PHONE,
      expect.objectContaining({ text: deliveryRow.text }),
      SENDER_PHONE,
    );

    await processOnReconnect(String(socket.user.id));
    expect(sendWhatsAppMock).toHaveBeenCalledTimes(2);
  });

  it("does not automatically retry an ambiguous permanent send error", async () => {
    const { io, socket } = await setup();
    sendWhatsAppMock.mockRejectedValue(new Error("WhatsApp rechazó el mensaje"));

    await sendFirstMessage(socket);
    expect(outboxStatus).toBe("failed");
    expect(io.roomFor(`user:${socket.user.id}`).emit).toHaveBeenCalledWith(
      "whatsapp_delivery_status",
      expect.objectContaining({ messageId: deliveryRow.id, status: "failed" }),
    );

    const processOnReconnect = setProcessorMock.mock.calls.at(-1)[0];
    await processOnReconnect(String(socket.user.id));
    expect(sendWhatsAppMock).toHaveBeenCalledTimes(1);
  });
});
