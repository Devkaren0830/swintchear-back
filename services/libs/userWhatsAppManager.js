import makeWASocket, {
  DisconnectReason,
  downloadContentFromMessage,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import ffmpegPath from "ffmpeg-static";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { useMySQLAuthState } from "./whatsappAuthState.js";
import pool from "./db.js";
import { uploadAudio, uploadFile } from "../utils/cloudinaryUpload.js";
import { parsePhoneNumberFromString } from "libphonenumber-js";

const sessions = new Map();
let io = null;
const seenMessages = new Map();
const recentOutgoing = new Map();
const PHONE_MISMATCH_CODE = "WHATSAPP_PHONE_MISMATCH";
const USER_IDENTITY_MISMATCH_CODE = "USER_IDENTITY_MISMATCH";
const PHONE_MISMATCH_MESSAGE =
  "El número de WhatsApp vinculado debe coincidir con el teléfono de tu cuenta.";

/**
 * Returns an E.164 number. WhatsApp and user records must include a country
 * code; accepting a local number here would make the account binding
 * ambiguous.
 */
function normalizePhoneNumber(phone) {
  if (typeof phone !== "string" || !phone.trim().startsWith("+")) return null;
  const parsed = parsePhoneNumberFromString(phone.trim());
  return parsed?.isValid() ? parsed.number : null;
}

async function convertAudioToWhatsAppFormat(buffer, inputExtension = "webm") {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "swintchear-audio-"));
  const inputPath = path.join(tempDir, `input.${inputExtension}`);
  const outputPath = path.join(tempDir, "output.ogg");
  try {
    await fs.writeFile(inputPath, buffer);
    await new Promise((resolve, reject) => {
      const process = spawn(ffmpegPath || "ffmpeg", [
        "-y",
        "-i", inputPath,
        "-vn",
        "-c:a", "libopus",
        "-b:a", "64k",
        "-ac", "1",
        outputPath,
      ]);
      let stderr = "";
      process.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      process.once("error", reject);
      process.once("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg no pudo convertir el audio (${code}): ${stderr.slice(-500)}`));
      });
    });
    const converted = await fs.readFile(outputPath);
    if (!converted.length) throw new Error("La conversión produjo un audio vacío");
    return converted;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

function phoneFromJid(...jids) {
  for (const jid of jids) {
    if (typeof jid !== "string") continue;
    const [rawValue, type] = jid.split("@");
    if (type !== "s.whatsapp.net") continue;
    // Baileys can include a device suffix (for example 573...:0@s.whatsapp.net).
    const value = rawValue?.split(":")[0];
    if (/^\d+$/.test(value)) return normalizePhoneNumber(`+${value}`) || `+${value}`;
  }
  return null;
}

const stateFor = (userId) => sessions.get(String(userId)) || {
  status: "disconnected", qr: null, error: null, socket: null, connecting: false,
  timer: null, healthTimer: null, processing: Promise.resolve(), stopped: false,
};

function emit(userId, payload) {
  io?.to(`user:${userId}`).emit("user_whatsapp", { userId, ...payload });
}

function isSocketOpen(session) {
  return Boolean(session.socket?.ws?.isOpen);
}

function scheduleReconnect(id, session) {
  if (session.stopped || session.timer || session.connecting) return;
  session.status = "reconnecting";
  emit(id, { status: session.status, qr: null });
  session.timer = setTimeout(() => {
    session.timer = null;
    start(id).catch((error) => {
      console.error(`Error reconectando WhatsApp (${id}):`, error.message);
    });
  }, 5000);
}

function startHealthWatchdog(id, session) {
  clearInterval(session.healthTimer);
  session.healthTimer = setInterval(() => {
    if (session.stopped || session.status !== "connected") return;
    if (!isSocketOpen(session)) {
      console.error(`WhatsApp usuario ${id}: socket sin conexión, iniciando reconexión`);
      session.socket = null;
      session.connecting = false;
      scheduleReconnect(id, session);
    }
  }, 30000);
}

async function downloadWhatsAppMedia(message, type) {
  const stream = await downloadContentFromMessage(message, type);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function unwrapWhatsAppMessage(message) {
  let content = message;
  for (let index = 0; index < 3; index += 1) {
    const wrapped = content?.ephemeralMessage?.message
      || content?.viewOnceMessage?.message
      || content?.viewOnceMessageV2?.message
      || content?.documentWithCaptionMessage?.message;
    if (!wrapped) break;
    content = wrapped;
  }
  return content || {};
}

async function rejectMismatchedPhone(id, session, sock, linkedPhone) {
  const error = new Error(PHONE_MISMATCH_MESSAGE);
  error.code = PHONE_MISMATCH_CODE;
  error.expectedPhone = session.ownerPhone;
  error.linkedPhone = linkedPhone;

  session.stopped = true;
  session.connecting = false;
  session.status = "phone_mismatch";
  session.error = error.message;
  session.qr = null;
  clearTimeout(session.timer);
  clearInterval(session.healthTimer);
  session.timer = null;
  session.healthTimer = null;
  if (session.socket === sock) session.socket = null;

  // Stop the Baileys transport before deleting its keys. The stopped flag
  // prevents the resulting "close" event from scheduling a reconnect.
  try { await sock.logout?.(); } catch (logoutError) {
    console.error(`Error cerrando sesión WhatsApp (${id}):`, logoutError.message);
  }
  try { sock.ws?.close(); } catch (closeError) {
    console.error(`Error cerrando WhatsApp (${id}):`, closeError.message);
  }
  try {
    const auth = await useMySQLAuthState(`user:${id}`);
    await auth.clearAuth();
  } catch (clearError) {
    console.error(`Error limpiando credenciales WhatsApp (${id}):`, clearError.message);
  }
  sessions.set(id, session);
  emit(id, {
    status: session.status,
    qr: null,
    error: error.message,
    code: error.code,
  });
  return error;
}

async function start(userId, expectedPhone = null) {
  const id = String(userId);
  const current = stateFor(id);
  const normalizedExpectedPhone = expectedPhone
    ? normalizePhoneNumber(expectedPhone)
    : null;
  if (expectedPhone && !normalizedExpectedPhone) {
    const error = new Error("El teléfono de la cuenta debe incluir un código de país válido.");
    error.code = USER_IDENTITY_MISMATCH_CODE;
    throw error;
  }
  if (
    normalizedExpectedPhone
    && current.ownerPhone
    && current.ownerPhone !== normalizedExpectedPhone
  ) {
    const error = new Error("La sesión de WhatsApp no pertenece al usuario autenticado.");
    error.code = USER_IDENTITY_MISMATCH_CODE;
    throw error;
  }
  if (current.status === "phone_mismatch") return current;
  if (current.connecting || current.status === "connected" || current.status === "waiting_qr") return current;
  const session = {
    ...current,
    connecting: true,
    status: "connecting",
    qr: null,
    error: null,
    stopped: false,
  };
  sessions.set(id, session);
  clearTimeout(session.timer);
  emit(id, { status: session.status, qr: null });
  try {
    const [users] = await pool.execute("SELECT phone FROM Users WHERE id = ?", [id]);
    const ownerPhone = normalizePhoneNumber(users[0]?.phone);
    if (!ownerPhone) throw new Error("El teléfono del usuario no tiene un código de país válido.");
    if (normalizedExpectedPhone && ownerPhone !== normalizedExpectedPhone) {
      const error = new Error("La identidad del usuario autenticado no coincide con su cuenta.");
      error.code = USER_IDENTITY_MISMATCH_CODE;
      throw error;
    }
    session.ownerPhone = ownerPhone;
    const { state, saveCreds } = await useMySQLAuthState(`user:${id}`);
    const { version } = await fetchLatestBaileysVersion();
    const sock = makeWASocket({
      version, auth: state, logger: pino({ level: "silent" }),
      browser: ["Chrome", "Desktop", "120.0.0.0"], printQRInTerminal: false,
      markOnlineOnConnect: false, syncFullHistory: false, keepAliveIntervalMs: 30000,
    });
    session.socket = sock;
    sock.ev.on("creds.update", () => {
      if (!session.stopped) saveCreds();
    });
    sock.ev.on("messages.upsert", ({ messages }) => {
      session.processing = session.processing
        .then(() => processMessages(id, sock, messages))
        .catch((error) => {
          console.error(`Error en cola de mensajes WhatsApp (${id}):`, error.message);
        });
    });
    sock.ev.on("connection.update", (update) => {
      if (update.qr) {
        session.status = "waiting_qr"; session.qr = update.qr; session.connecting = false;
        emit(id, { status: session.status, qr: session.qr });
      }
      if (update.connection === "open") {
        const linkedPhone = phoneFromJid(sock.user?.id, sock.user?.jid);
        if (linkedPhone !== session.ownerPhone) {
          rejectMismatchedPhone(id, session, sock, linkedPhone).catch((error) => {
            console.error(`Error validando el teléfono WhatsApp (${id}):`, error.message);
          });
          return;
        }
        clearTimeout(session.timer);
        session.timer = null;
        session.status = "connected"; session.qr = null; session.connecting = false;
        startHealthWatchdog(id, session);
        emit(id, { status: session.status, qr: null });
      }
      if (update.connection === "close") {
        if (session.socket !== sock || session.stopped) return;
        session.socket = null; session.connecting = false; session.qr = null;
        const code = new Boom(update.lastDisconnect?.error)?.output?.statusCode;
        console.error(`WhatsApp usuario ${id} desconectado: ${DisconnectReason[code] || code || "razón desconocida"}`);
        session.status = code === DisconnectReason.loggedOut ? "disconnected" : "reconnecting";
        emit(id, { status: session.status, qr: null });
        if (
          code !== DisconnectReason.loggedOut
          && code !== DisconnectReason.connectionReplaced
          && !session.stopped
        ) {
          scheduleReconnect(id, session);
        }
      }
    });
    return session;
  } catch (error) {
    session.connecting = false; session.status = "disconnected"; session.error = error.message;
    sessions.set(id, session);
    emit(id, { status: session.status, qr: null, error: error.message });
    throw error;
  }
}

async function processMessages(userId, sock, messages = []) {
  const owner = stateFor(userId).ownerPhone;
  for (const msg of messages) {
    const remote = msg.key?.remoteJid;
    const id = msg.key?.id;
    if (!remote || !id || remote.endsWith("@g.us") || remote === "status@broadcast" || seenMessages.has(`${userId}:${id}`)) continue;
    seenMessages.set(`${userId}:${id}`, Date.now());
    if (seenMessages.size > 5000) seenMessages.delete(seenMessages.keys().next().value);
    const contactPhone = phoneFromJid(
      msg.key.fromMe ? remote : msg.key.remoteJidAlt,
      msg.key.fromMe ? msg.key.remoteJidAlt : remote,
      msg.key.participantAlt,
      msg.key.participant,
    );
    const content = unwrapWhatsAppMessage(msg.message);
    const audioMessage = content.audioMessage;
    const documentMessage = content.documentMessage;
    const text = content.conversation
      || content.extendedTextMessage?.text
      || documentMessage?.caption
      || "";
    const type = audioMessage ? "audio" : documentMessage ? "file" : "text";
    const sender = msg.key.fromMe ? owner : contactPhone;
    const receiver = msg.key.fromMe ? contactPhone : owner;
    if (!sender || !receiver) continue;
    if (
      (type === "text" && !text.trim())
      || (type === "audio" && !audioMessage)
      || (type === "file" && !documentMessage)
    ) {
      continue;
    }
    const contactName = !msg.key.fromMe && typeof msg.pushName === "string"
      ? msg.pushName.trim().slice(0, 255)
      : null;
    const dedupeText = text || documentMessage?.fileName || type;
    const outgoingKey = `${userId}:${contactPhone?.replace(/\D/g, "")}:${dedupeText}`;
    if (msg.key.fromMe && recentOutgoing.has(outgoingKey)) {
      recentOutgoing.delete(outgoingKey);
      continue;
    }
    try {
      let audio = null;
      let files = null;
      if (audioMessage) {
        const buffer = await downloadWhatsAppMedia(audioMessage, "audio");
        const normalizedAudio = await convertAudioToWhatsAppFormat(
          buffer,
          audioMessage.mimetype?.includes("ogg") ? "ogg" : "webm",
        );
        audio = await uploadAudio(
          `data:audio/ogg;codecs=opus;base64,${normalizedAudio.toString("base64")}`,
        );
      } else if (documentMessage) {
        const buffer = await downloadWhatsAppMedia(documentMessage, "document");
        const fileName = documentMessage.fileName || `whatsapp-${id}`;
        const url = await uploadFile(
          `data:${documentMessage.mimetype || "application/octet-stream"};base64,${buffer.toString("base64")}`,
          fileName,
        );
        files = [{
          name: fileName,
          url,
          size: Number(documentMessage.fileLength || 0),
          type: documentMessage.mimetype || "application/octet-stream",
        }];
      }
      const [result] = await pool.execute(
        "INSERT INTO Messages (sender_phone, receiver_phone, text, type, audio, files) VALUES (?, ?, ?, ?, ?, ?)",
        [sender, receiver, text, type, audio, files ? JSON.stringify(files) : null],
      );
      const message = {
        id: result.insertId,
        senderPhone: sender,
        receiverPhone: receiver,
        text,
        type,
        audio,
        files,
        images: null,
        videos: null,
        isRead: false,
        time: new Date().toLocaleTimeString("es-CO", {
          hour: "2-digit",
          minute: "2-digit",
        }),
        createdAt: new Date().toISOString(),
      };
      io?.to(`user:${userId}`).emit("whatsapp_message", {
        ...message,
        eventId: id,
        contactName,
        fromMe: Boolean(msg.key.fromMe),
      });
      if (msg.key.fromMe) io?.to(receiver).emit("receive_message", message);
    } catch (error) {
      console.error("Error procesando mensaje de WhatsApp de usuario:", error.message);
      io?.to(`user:${userId}`).emit("whatsapp_message_error", {
        error: `No se pudo procesar el mensaje multimedia de WhatsApp: ${error.message}`,
      });
    }
  }
}

export function setUserWhatsAppSocketIO(socketIO) { io = socketIO; }
export {
  normalizePhoneNumber,
  phoneFromJid,
  PHONE_MISMATCH_CODE,
  PHONE_MISMATCH_MESSAGE,
  USER_IDENTITY_MISMATCH_CODE,
};
export function getUserWhatsAppStatus(userId) {
  const s = stateFor(userId);
  if (s.status === "connected" && !isSocketOpen(s)) {
    s.socket = null;
    s.connecting = false;
    scheduleReconnect(String(userId), s);
  }
  return { status: s.status, qr: s.qr, error: s.error || null };
}
export async function ensureUserWhatsApp(userId, expectedPhone = null) {
  return start(userId, expectedPhone);
}
export async function logoutUserWhatsApp(userId) {
  const id = String(userId); const s = stateFor(id);
  s.stopped = true;
  clearTimeout(s.timer);
  clearInterval(s.healthTimer);
  s.timer = null;
  s.healthTimer = null;
  try { await s.socket?.logout(); } catch (error) { /* socket may already be closed */ }
  await useMySQLAuthState(`user:${id}`).then((a) => a.clearAuth());
  sessions.delete(id);
  emit(id, { status: "disconnected", qr: null });
}
async function downloadRemoteMedia(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`No se pudo descargar el archivo (${response.status})`);
  const contentType = response.headers.get("content-type") || "";
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error("WhatsApp recibió un audio vacío");
  return {
    buffer,
    extension: contentType.includes("ogg") ? "ogg" : "webm",
  };
}

export async function sendUserWhatsAppMessage(userId, phone, payload, expectedPhone = null) {
  const normalizedExpectedPhone = expectedPhone
    ? normalizePhoneNumber(expectedPhone)
    : null;
  const s = stateFor(userId);
  if (
    expectedPhone
    && (!normalizedExpectedPhone || (s.ownerPhone && s.ownerPhone !== normalizedExpectedPhone))
  ) {
    const error = new Error("La sesión de WhatsApp no pertenece al usuario autenticado.");
    error.code = USER_IDENTITY_MISMATCH_CODE;
    throw error;
  }
  if (s.status === "phone_mismatch") {
    const error = new Error(PHONE_MISMATCH_MESSAGE);
    error.code = PHONE_MISMATCH_CODE;
    throw error;
  }
  if (!s.socket || s.status !== "connected" || !isSocketOpen(s)) {
    s.socket = null;
    s.connecting = false;
    scheduleReconnect(String(userId), s);
    throw new Error("WhatsApp perdió la conexión; reconectando automáticamente");
  }
  const normalizedPhone = normalizePhoneNumber(phone);
  if (!normalizedPhone) {
    throw new Error("El número destinatario debe incluir un código de país válido.");
  }
  const jid = `${normalizedPhone.slice(1)}@s.whatsapp.net`;
  const text = typeof payload === "string" ? payload : payload.text || "";
  const type = typeof payload === "string" ? "text" : payload.type || "text";
  const dedupeText = text || payload.fileName || payload.files?.[0]?.name || type;
  recentOutgoing.set(`${userId}:${normalizedPhone.slice(1)}:${dedupeText}`, Date.now());
  if (type === "audio" && payload.audio) {
    const remoteAudio = await downloadRemoteMedia(payload.audio);
    const audio = await convertAudioToWhatsAppFormat(
      remoteAudio.buffer,
      remoteAudio.extension,
    );
    return s.socket.sendMessage(jid, {
      audio,
      mimetype: "audio/ogg; codecs=opus",
      ptt: true,
    });
  }
  if (type === "file" && payload.files?.[0]?.url) {
    const file = payload.files[0];
    return s.socket.sendMessage(jid, {
      document: await downloadRemoteMedia(file.url),
      fileName: file.name || "archivo",
      mimetype: file.type || "application/octet-stream",
    });
  }
  return s.socket.sendMessage(jid, { text });
}
