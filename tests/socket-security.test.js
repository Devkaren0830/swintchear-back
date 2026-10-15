import { beforeEach, describe, expect, it, vi } from "vitest";

const executeMock = vi.fn();
const queryMock = vi.fn();
const decodeTokenMock = vi.fn();

vi.mock("../services/libs/db.js", () => ({
  default: {
    execute: executeMock,
    query: queryMock,
  },
}));

vi.mock("../services/libs/jwt.js", () => ({
  decodeToken: decodeTokenMock,
}));

vi.mock("../services/utils/cloudinaryUpload.js", () => ({
  uploadImages: vi.fn(),
  uploadAudio: vi.fn(),
}));

const { registerSocketEvents } = await import("../services/socket/socketEvents.js");
const { normalizePhoneNumber, phoneFromJid } = await import("../services/libs/userWhatsAppManager.js");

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

function createIo(socket) {
  const handlers = new Map();
  const room = { emit: vi.fn() };
  return {
    use: vi.fn((middleware) => {
      socket.authMiddleware = middleware;
    }),
    on: vi.fn((event, handler) => handlers.set(event, handler)),
    emit: vi.fn(),
    to: vi.fn(() => room),
    connect() {
      return handlers.get("connection")?.(socket);
    },
    room,
  };
}

async function connectedSocket(phone = "+573001234567") {
  decodeTokenMock.mockReturnValue({ id: 1, phone });
  const socket = createSocket();
  const io = createIo(socket);
  registerSocketEvents(io);
  await new Promise((resolve, reject) => {
    socket.authMiddleware(socket, (error) => (error ? reject(error) : resolve()));
  });
  io.connect();
  await socket.trigger("join", phone);
  return { io, socket };
}

describe("Autorización de eventos Socket.io", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockResolvedValue([{ insertId: 42 }]);
    queryMock.mockResolvedValue([[]]);
  });

  it("rechaza un senderPhone falsificado al enviar mensajes", async () => {
    const { socket } = await connectedSocket();
    executeMock.mockClear();

    await socket.trigger("send_message", {
      senderPhone: "+525512345678",
      receiverPhone: "+573109876543",
      text: "Mensaje legítimo",
    });

    expect(socket.emit).toHaveBeenCalledWith("message_error", {
      error: "Identidad no válida",
    });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("rechaza cargar historial usando otro usuario como sender", async () => {
    const { socket } = await connectedSocket();
    executeMock.mockClear();

    await socket.trigger("load_history", {
      senderPhone: "+525512345678",
      receiverPhone: "+573109876543",
    });

    expect(socket.emit).toHaveBeenCalledWith("history_error", {
      error: "No autorizado para cargar este historial",
    });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("recupera del historial los mensajes guardados mientras el cliente estaba desconectado", async () => {
    const userPhone = "+573001234567";
    const contactPhone = "+573109876543";
    const { socket } = await connectedSocket(userPhone);
    executeMock.mockReset();
    queryMock.mockReset();
    executeMock.mockResolvedValueOnce([[{ total: 1 }]]);
    queryMock.mockResolvedValueOnce([[
      {
        id: 91,
        sender_phone: contactPhone,
        receiver_phone: userPhone,
        text: "Mensaje recibido mientras estaba desconectada",
        type: "text",
        images: JSON.stringify([
          "https://res.cloudinary.com/test/image/upload/offline.jpg",
        ]),
        is_read: 0,
        created_at: new Date("2026-10-08T12:00:00.000Z"),
      },
    ]]);

    await socket.trigger("load_history", {
      senderPhone: userPhone,
      receiverPhone: contactPhone,
    });

    expect(socket.emit).toHaveBeenCalledWith(
      "history_loaded",
      expect.objectContaining({
        receiverPhone: contactPhone,
        history: [
          expect.objectContaining({
            id: 91,
            senderPhone: contactPhone,
            receiverPhone: userPhone,
            text: "Mensaje recibido mientras estaba desconectada",
            images: [
              "https://res.cloudinary.com/test/image/upload/offline.jpg",
            ],
            from: "them",
            isRead: false,
          }),
        ],
      }),
    );
  });

  it("marca como leídos solo mensajes del contacto dirigidos al usuario autenticado", async () => {
    const { io, socket } = await connectedSocket();
    executeMock.mockClear();

    await socket.trigger("mark_as_read", {
      messageIds: [7, 8],
      senderPhone: "+573109876543",
    });

    expect(executeMock).toHaveBeenCalledWith(
      expect.stringContaining("receiver_phone = ?"),
      [7, 8, "+573109876543", "+573001234567"],
    );
    expect(io.room.emit).toHaveBeenCalledWith("messages_read", {
      messageIds: [7, 8],
    });
  });

  it("rechaza editar mensajes cuando el senderPhone del cliente no coincide", async () => {
    const { socket } = await connectedSocket();
    executeMock.mockClear();

    await socket.trigger("edit_message", {
      messageId: 9,
      text: "Texto alterado",
      senderPhone: "+525512345678",
      type: "direct",
    });

    expect(socket.emit).toHaveBeenCalledWith("message_error", {
      error: "Identidad no válida",
    });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it("normaliza los teléfonos con código de país antes de aislar la sala", async () => {
    expect(normalizePhoneNumber("+57 300 123 4567")).toBe("+573001234567");
    expect(phoneFromJid("573001234567:0@s.whatsapp.net")).toBe("+573001234567");

    const { socket } = await connectedSocket();
    expect(socket.phone).toBe("+573001234567");
    expect(socket.join).toHaveBeenCalledWith("+573001234567");
  });

  it("rechaza sockets administrativos en el canal de usuarios", async () => {
    decodeTokenMock.mockReturnValue({ id: 99, role: "admin" });
    const socket = createSocket();
    const io = createIo(socket);
    registerSocketEvents(io);

    let error;
    await new Promise((resolve) => {
      socket.authMiddleware(socket, (middlewareError) => {
        error = middlewareError;
        resolve();
      });
    });

    expect(error).toEqual(expect.any(Error));
    expect(error.message).toBe("Token inválido o expirado");
  });
});
