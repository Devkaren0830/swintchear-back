import makeWASocket, {
  Browsers,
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
import { findWhatsAppMessageByProviderId } from "./whatsappMessageCorrelation.js";
import { saveWhatsAppContact } from "./whatsappSync.js";
import { uploadAudio, uploadFile, uploadImage } from "../utils/cloudinaryUpload.js";
import { parsePhoneNumberFromString } from "libphonenumber-js";
import { sendPushNotification } from "./pushNotifications.js";
import {
  getDefaultNotificationSchedule,
  isWithinNotificationSchedule,
} from "./notificationSchedule.js";

const sessions = new Map();
let io = null;
let pendingDeliveryProcessor = null;
const seenMessages = new Map();
const recentOutgoing = new Map();
let baileysVersionPromise = null;
const PHONE_MISMATCH_CODE = "WHATSAPP_PHONE_MISMATCH";
const USER_IDENTITY_MISMATCH_CODE = "USER_IDENTITY_MISMATCH";
const PHONE_MISMATCH_MESSAGE =
  "El número de WhatsApp vinculado debe coincidir con el teléfono de tu cuenta.";

// Track last disconnect reasons for debugging
const disconnectHistory = new Map(); // userId -> { code, reason, timestamp, count }

/**
 * Returns an E.164 number. Accepts numbers with or without the leading "+";
 * if the number looks like a bare E.164 digit string (10-15 digits), the "+"
 * is prepended before parsing.
 */
function normalizePhoneNumber(phone) {
  if (typeof phone !== "string" || !phone.trim()) return null;
  let cleaned = phone.trim();
  if (!cleaned.startsWith("+") && /^\d{10,15}$/.test(cleaned)) {
    cleaned = "+" + cleaned;
  }
  const parsed = parsePhoneNumberFromString(cleaned);
  return parsed?.isValid() ? parsed.number : null;
}

// Duración (s) leyendo el último granule position de un ogg/opus (48 kHz).
async function getOggDurationSeconds(buffer) {
  try {
    const idx = buffer.lastIndexOf("OggS");
    if (idx < 0 || buffer.length < idx + 14) return 1;
    const granule = Number(buffer.readBigUInt64LE(idx + 6));
    return Math.max(1, Math.round(granule / 48000));
  } catch {
    return 1;
  }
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
        "-map_metadata", "-1",
        "-c:a", "libopus",
        "-b:a", "48k",
        "-ar", "48000",
        "-ac", "1",
        "-application", "voip",
        "-avoid_negative_ts", "make_zero",
        "-f", "ogg",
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
    if (type !== "s.whatsapp.net" && type !== "lid") continue;
    // Baileys can include a device suffix (for example 573...:0@s.whatsapp.net).
    const value = rawValue?.split(":")[0];
    if (!/^\d+$/.test(value)) continue;
    // Validar con libphonenumber: un LID (identificador interno) tiene más
    // dígitos que un teléfono real y no debe guardarse como número.
    const normalized = normalizePhoneNumber(`+${value}`);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * Resuelve el teléfono real de un mensaje. Primero intenta con los JIDs
 * directos (remoteJid / remoteJidAlt / participant). Si solo hay un LID,
 * lo consulta al signalRepository de Baileys para obtener el PN real.
 */
async function resolvePhoneFromKey(sock, key, fromMe) {
  const remote = key.remoteJid;
  const direct = phoneFromJid(
    fromMe ? remote : key.remoteJidAlt,
    fromMe ? key.remoteJidAlt : remote,
    key.participantAlt,
    key.participant,
  );
  if (direct) return direct;

  const lidJid = [remote, key.participant].find((j) => j?.endsWith("@lid"));
  if (lidJid && sock?.signalRepository?.lidMapping?.getPNForLID) {
    try {
      const pnJid = await sock.signalRepository.lidMapping.getPNForLID(lidJid);
      if (pnJid) return phoneFromJid(pnJid);
    } catch (e) {
      console.log(`ℹ️ No se pudo resolver PN para LID ${lidJid}: ${e.message}`);
    }
  }
  return null;
}

const stateFor = (userId) => sessions.get(String(userId)) || {
  status: "disconnected", qr: null, pairingCode: null, error: null, socket: null, connecting: false,
  timer: null, healthTimer: null, processing: Promise.resolve(), stopped: false, nextStartAt: 0,
  logoutHandled: false,
  pairingDone: false,
};

function emit(userId, payload) {
  io?.to(`user:${userId}`).emit("user_whatsapp", { userId, ...payload });
}

function isSocketOpen(session) {
  return Boolean(session.socket?.ws?.isOpen);
}

async function waitForSocketOpen(socket, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (socket?.ws?.isOpen) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("WhatsApp no abrió la conexión a tiempo.");
}

function scheduleReconnect(id, session) {
  if (session.stopped || session.timer || session.connecting) return;

  // Incrementar contador de reintentos
  session.reconnectAttempts = (session.reconnectAttempts || 0) + 1;
  const attempt = session.reconnectAttempts;
  const maxAttempts = 10;

  // Sesión ya vinculada: nunca rendirse. Tras los intentos rápidos se sigue
  // reintentando cada 5 min para no perder mensajes si WhatsApp o la red caen.
  // Una sesión en proceso de vincular (QR/código) sí se corta para que el
  // frontend pida una credencial nueva.
  const slowRetry = attempt > maxAttempts && !session.pairingMode && session.everConnected === true;
  if (attempt > maxAttempts && !slowRetry) {
    session.status = "disconnected";
    session.reconnectAttempts = 0;
    emit(id, {
      status: session.status,
      qr: null,
      error: "Se agotaron los intentos de reconexión.",
    });
    console.error(`❌ [WhatsApp:${id}] Máximo de reintentos de reconexión alcanzado.`);
    return;
  }

  // Backoff exponencial con jitter: 5s, 10s, 20s, 40s, 60s...
  const baseDelay = slowRetry ? 300000 : Math.min(5000 * Math.pow(2, attempt - 1), 60000);
  const jitter = baseDelay * 0.2 * (Math.random() * 2 - 1); // ±20%
  const delay = Math.floor(baseDelay + jitter);

  session.status = "reconnecting";
  emit(id, { status: session.status, qr: null, reconnectAttempt: attempt, maxAttempts, delay });

  console.log(
    `🔄 [WhatsApp:${id}] Programando reconexión en ${(delay / 1000).toFixed(1)}s ` +
    `(intento ${attempt}/${maxAttempts}, modo: ${session.pairingMode ? "código" : "QR"})`,
  );

  session.timer = setTimeout(() => {
    session.timer = null;
    // Reanudar con el MISMO método con el que se estaba vinculando.
    // Sin esto, una sesión por código reconectaría en modo QR.
    start(id, session.ownerPhone || null, Boolean(session.pairingMode)).catch((error) => {
      console.error(`Error reconectando WhatsApp (${id}):`, error.message);
    });
  }, delay);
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

async function start(userId, expectedPhone = null, pairingMode = false) {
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
  if (
    Date.now() < (current.nextStartAt || 0)
    || current.connecting
    || current.status === "connected"
    || current.status === "waiting_qr"
    || current.status === "waiting_pairing_code"
  ) return current;
  const session = {
    ...current,
    connecting: true,
    status: "connecting",
    qr: null,
    pairingCode: null,
    pairingMode,
    pairingDone: false,
    pairingRequested: false,   // NUEVO
    pairingExpired: false,
    error: null,
    stopped: false,
    logoutHandled: false,
    reconnectAttempts: 0,
  };
  sessions.set(id, session);
  clearTimeout(session.timer);
  emit(id, { status: session.status, qr: null });
  try {
    const [users] = await pool.execute("SELECT phone FROM Users WHERE id = ?", [id]);
    if (!users[0]) {
      throw new Error(
        `No existe el usuario con id ${id}. Cierra sesión y vuelve a entrar para renovar tus datos de sesión.`,
      );
    }
    const ownerPhone = normalizePhoneNumber(users[0]?.phone);
    if (!ownerPhone) throw new Error("El teléfono del usuario no tiene un código de país válido.");
    if (normalizedExpectedPhone && ownerPhone !== normalizedExpectedPhone) {
      const error = new Error("La identidad del usuario autenticado no coincide con su cuenta.");
      error.code = USER_IDENTITY_MISMATCH_CODE;
      throw error;
    }
    session.ownerPhone = ownerPhone;
    const { state, saveCreds } = await useMySQLAuthState(`user:${id}`);
    if (!baileysVersionPromise) {
      baileysVersionPromise = fetchLatestBaileysVersion().catch((error) => {
        baileysVersionPromise = null;
        throw error;
      });
    }
    const { version } = await baileysVersionPromise;
    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: "silent" }),
      browser: Browsers.ubuntu("Chrome"),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      keepAliveIntervalMs: 15000,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
    });
    session.socket = sock;
    session.credsSaving = Promise.resolve(); // Track creds save promise
    sock.ev.on("creds.update", () => {
      if (!session.stopped) session.credsSaving = Promise.resolve(saveCreds()).catch((e) =>
        console.error(`Error guardando creds (${id}):`, e.message));
    });
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      console.log(
        `📩 [WhatsApp:${id}] messages.upsert type=${type} cantidad=${messages?.length ?? 0} ` +
        `jids=${(messages || []).map((m) => m.key?.remoteJid).join(", ")}`,
      );
      session.processing = session.processing
        .then(() =>
          processMessages(id, sock, messages, {
            notifyForIncoming: type === "notify",
          }),
        )
        .catch((error) => {
          console.error(`Error en cola de mensajes WhatsApp (${id}):`, error.message);
        });
    });
    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr, isNewLogin } = update;

      // Log detallado para debugging
      console.log(`🔄 [WhatsApp:${id}] Connection update:`, {
        connection,
        hasQr: !!qr,
        isNewLogin,
        lastDisconnectError: lastDisconnect?.error?.message,
        lastDisconnectCode: lastDisconnect?.error?.output?.statusCode,
        pairingMode: session.pairingMode,
      });

      if (update.qr && !session.pairingMode) {
        session.status = "waiting_qr"; 
        session.qr = update.qr; 
        session.pairingCode = null; 
        session.connecting = false;
        session.reconnectAttempts = 0; // Reset al recibir QR
        emit(id, { status: session.status, qr: session.qr });
      }

      // Pedir el código cuando llega el qr, una sola vez (modo pairing)
      if (
        update.qr &&
        session.pairingMode &&
        !session.pairingRequested &&
        !state.creds.registered
      ) {
        session.pairingRequested = true;
        try {
          const pairingCode = await sock.requestPairingCode(ownerPhone.replace("+", ""));
          session.status = "waiting_pairing_code";
          session.pairingCode = pairingCode;
          session.pairingDone = true;
          session.qr = null;
          session.connecting = false;
          console.log(`🔑 [WhatsApp:${id}] Código generado: ${pairingCode}`);
          emit(id, { status: session.status, qr: null, pairingCode });
        } catch (error) {
          session.pairingRequested = false;
          session.error = `No se pudo generar el código: ${error.message}`;
          session.status = "disconnected";
          session.connecting = false;
          emit(id, { status: session.status, qr: null, error: session.error });
        }
      }

      if (update.connection === "open") {
        clearTimeout(session.timer);
        session.timer = null;
        if (session.pairingMode && !session.pairingDone) return;
        
        const linkedPhone = phoneFromJid(sock.user?.id, sock.user?.jid);
        console.log(`🔍 [WhatsApp:${id}] Validando teléfono: linked=${linkedPhone}, expected=${session.ownerPhone}`);
        
        // Validación más permisiva: aceptar tanto el número exacto como versiones sin +
        const linkedNormalized = linkedPhone?.replace("+", "");
        const expectedNormalized = session.ownerPhone?.replace("+", "");
        
        if (linkedPhone && linkedNormalized !== expectedNormalized) {
          console.warn(`⚠️ [WhatsApp:${id}] Mismatch de teléfono detectado:`, {
            linkedPhone,
            linkedNormalized,
            expectedNormalized,
            sessionOwnerPhone: session.ownerPhone,
          });
          rejectMismatchedPhone(id, session, sock, linkedPhone).catch((error) => {
            console.error(`Error validando el teléfono WhatsApp (${id}):`, error.message);
          });
          return;
        }
        session.status = "connected"; 
        session.qr = null; 
        session.pairingCode = null; 
        session.connecting = false;
        session.linking = false;
        // Vinculado de verdad: salir del modo pairing para que ningún cierre
        // posterior se tome como "código expirado" ni se genere otro código.
        session.pairingMode = false;
        session.reconnectAttempts = 0;
        startHealthWatchdog(id, session);
        emit(id, { status: session.status, qr: null });
        session.everConnected = true;
        console.log(`✅ [WhatsApp:${id}] Conectado correctamente para ${session.ownerPhone}`);
        if (pendingDeliveryProcessor) {
          Promise.resolve(pendingDeliveryProcessor(id)).catch((error) => {
            console.error(
              `Error procesando mensajes WhatsApp pendientes (${id}):`,
              error.message,
            );
          });
        }
      }
      if (update.connection === "close") {
        if (session.socket !== sock || session.stopped) return;
        session.socket = null; 
        session.connecting = false; 
        session.qr = null; 
        session.pairingCode = null;
        const code = new Boom(update.lastDisconnect?.error)?.output?.statusCode;
        const reason = DisconnectReason[code] || code || "razón desconocida";
        const errorMsg = lastDisconnect?.error?.message || "Sin mensaje";

        // Registrar en historial de desconexiones
        const history = disconnectHistory.get(id) || { count: 0 };
        history.count++;
        history.lastCode = code;
        history.lastReason = reason;
        history.lastError = errorMsg;
        history.lastTimestamp = Date.now();
        disconnectHistory.set(id, history);

        console.error(`❌ [WhatsApp:${id}] Desconectado: ${reason} (code: ${code}). Error: ${errorMsg}. Intentos: ${history.count}`);

        // Manejar restartRequired (515) - normal tras vincular por código.
        // IMPORTANTE: hay que sacar la sesión de "waiting_pairing_code" ANTES de
        // llamar start(), si no el guard inicial devuelve la sesión vieja y nunca
        // se crea el socket definitivo (la vinculación queda cargando para siempre).
        if (code === DisconnectReason.restartRequired) {
          console.log(`🔁 [WhatsApp:${id}] Reinicio requerido tras vincular, reconectando...`);
          session.pairingMode = false;
          session.pairingRequested = false;
          session.linking = true;
          session.status = "connecting";
          session.connecting = false;
          session.nextStartAt = 0;
          emit(id, { status: "connecting", qr: null });
          Promise.resolve(session.credsSaving)
            .then(() => start(id, session.ownerPhone || null, false))
            .catch((e) => console.error(`Error reiniciando tras vincular (${id}):`, e.message));
          return;
        }

        // Un socket en pairingMode que se cerró sin llegar al 515 significa que el
        // código expiró (408 "QR refs attempts ended") o el login fue rechazado
        // (401 tras reusar creds.me). NO reconectar: reusar esas creds en modo
        // pairing genera nuevos códigos solos y el código del frontend queda
        // apuntando a un socket muerto. Cortamos y pedimos que genere otro.
        if (session.pairingMode && !session.linking) {
          console.log(`⌛ [WhatsApp:${id}] Código expirado o socket cerrado sin vincular (code ${code}).`);
          session.pairingMode = false;
          session.pairingRequested = false;
          session.status = "disconnected";
          session.error = "El código expiró. Genera uno nuevo.";
          session.pairingExpired = true;
          emit(id, {
            status: "disconnected",
            qr: null,
            pairingCode: null,
            error: session.error,
            code: "PAIRING_EXPIRED",
          });
          useMySQLAuthState(`user:${id}`)
            .then((auth) => auth.clearAuth())
            .catch((e) => console.error(`Error limpiando auth (${id}):`, e.message));
          return;
        }

        // Determinar si debemos reconectar automáticamente
        const shouldAutoReconnect = [
          DisconnectReason.connectionLost,
          DisconnectReason.connectionClosed,
          DisconnectReason.timedOut,
          DisconnectReason.restartRequired,
        ].includes(code) || code === undefined;

        session.status = code === DisconnectReason.loggedOut ? "disconnected" : "reconnecting";
        session.nextStartAt = 0;
        emit(id, { status: session.status, qr: null });

        if (code === DisconnectReason.loggedOut && !session.stopped && !session.logoutHandled) {
          session.logoutHandled = true;
          session.everConnected = false;
          session.linking = false;
          useMySQLAuthState(`user:${id}`)
            .then((auth) => auth.clearAuth())
            .then(() => scheduleReconnect(id, session))
            .catch((error) => {
              console.error(`Error limpiando la sesión de WhatsApp (${id}):`, error.message);
            });
        } else if (code === DisconnectReason.connectionReplaced) {
          // Otro dispositivo tomó el control - no reconectar, limpiar auth
          console.log(`⚠️ [WhatsApp:${id}] Conexión reemplazada por otro dispositivo.`);
          emit(id, { 
            status: "disconnected", 
            qr: null, 
            error: "Otro dispositivo ha vinculado esta cuenta. Escanea el QR nuevamente.",
            code: "CONNECTION_REPLACED"
          });
          useMySQLAuthState(`user:${id}`)
            .then((auth) => auth.clearAuth())
            .catch((error) => {
              console.error(`Error limpiando auth tras connectionReplaced (${id}):`, error.message);
            });
        } else if (shouldAutoReconnect && !session.stopped) {
          // Reintentar con backoff exponencial; tras los intentos rápidos
          // scheduleReconnect sigue cada 5 min (sesión vinculada).
          scheduleReconnect(id, session);
        }
      }

      // Manejar nuevo login
      if (isNewLogin) {
        console.log(`🔑 [WhatsApp:${id}] Nuevo login detectado`);
      }
    });
    return session;
  } catch (error) {
    console.error(`❌ [WhatsApp:${id}] start() falló:`, error.message, error.stack);
    session.connecting = false; 
    session.status = "disconnected"; 
    session.linking = false;
    session.error = error.message;
    sessions.set(id, session);
    emit(id, { status: session.status, qr: null, error: error.message });
    throw error;
  }
}

async function processMessages(
  userId,
  sock,
  messages = [],
  { notifyForIncoming = false } = {},
) {
  const owner = stateFor(userId).ownerPhone;
  for (const msg of messages) {
    const remote = msg.key?.remoteJid;
    const id = msg.key?.id;
    if (!remote || !id) {
      console.log(`📩 [WhatsApp:${userId}] Descartado: sin remoteJid/id (remote=${remote}, id=${id})`);
      continue;
    }
    if (remote.endsWith("@g.us") || remote === "status@broadcast") {
      console.log(`📩 [WhatsApp:${userId}] Descartado: chat de grupo/status (${remote})`);
      continue;
    }
    if (seenMessages.has(`${userId}:${id}`)) continue;
    seenMessages.set(`${userId}:${id}`, Date.now());
    if (seenMessages.size > 5000) seenMessages.delete(seenMessages.keys().next().value);
    const contactPhone = await resolvePhoneFromKey(sock, msg.key, msg.key.fromMe);
    const content = unwrapWhatsAppMessage(msg.message);
    const audioMessage = content.audioMessage;
    const documentMessage = content.documentMessage;
    const imageMessage = content.imageMessage;
    const text = content.conversation
      || content.extendedTextMessage?.text
      || imageMessage?.caption
      || documentMessage?.caption
      || "";
    const type = audioMessage
      ? "audio"
      : imageMessage
        ? "image"
        : documentMessage
          ? "file"
          : "text";
    const sender = msg.key.fromMe ? owner : contactPhone;
    const receiver = msg.key.fromMe ? contactPhone : owner;
    if (!sender || !receiver) {
      console.log(
        `📩 [WhatsApp:${userId}] Descartado: número sin resolver → sender=${sender}, receiver=${receiver} | ` +
        `remoteJid=${msg.key.remoteJid}, remoteJidAlt=${msg.key.remoteJidAlt}, ` +
        `participant=${msg.key.participant}, contactPhone=${contactPhone}`,
      );
      continue;
    }
    if (sender === receiver) {
      console.warn(`⚠️ Mensaje descartado: sender === receiver (${sender}). Posible LID mal resuelto.`);
      continue;
    }
    const contactName = !msg.key.fromMe && typeof msg.pushName === "string"
      ? msg.pushName.trim().slice(0, 255)
      : null;
    if (
      (type === "text" && !text.trim())
      || (type === "audio" && !audioMessage)
      || (type === "image" && !imageMessage)
      || (type === "file" && !documentMessage)
    ) {
      console.log(
        `📩 [WhatsApp:${userId}] Descartado: contenido sin soporte/vacío → type=${type}, ` +
        `text="${text}", contact=${sender === owner ? receiver : sender} | ` +
        `claves=${Object.keys(content).join(",")}`,
      );
      continue;
    }
    const dedupeText = text || documentMessage?.fileName || (type === "image" ? "image" : type);
    const outgoingKey = `${userId}:${contactPhone?.replace(/\D/g, "")}:${dedupeText}`;
    if (msg.key.fromMe && recentOutgoing.has(outgoingKey)) {
      console.log(`📩 [WhatsApp:${userId}] Descartado: eco saliente (${dedupeText})`);
      recentOutgoing.delete(outgoingKey);
      continue;
    }
    try {
      const correlatedMessage = await findWhatsAppMessageByProviderId(
        pool,
        sender,
        id,
      );
      if (correlatedMessage) {
        console.log(
          `ℹ️ [WhatsApp:${userId}] Eco vinculado al mensaje ${correlatedMessage.id}; no se duplica`,
        );
        continue;
      }

      // Alta del contacto (Users + Contacts): sin esta fila `getContacts`
      // (`FROM Users u ... WHERE c.id IS NOT NULL OR last_msg_ids...`) nunca
      // devuelve la conversación, aunque el mensaje sí esté en Messages.
      const otherPhone = sender === owner ? receiver : sender;
      try {
        await saveWhatsAppContact(otherPhone, contactName, owner);
      } catch (contactError) {
        console.error(
          `❌ [WhatsApp:${userId}] Error guardando contacto ${otherPhone}: ${contactError.message}`,
        );
      }

      let audio = null;
      let files = null;
      let images = null;
      if (imageMessage) {
        const buffer = await downloadWhatsAppMedia(imageMessage, "image");
        const imageUrl = await uploadImage(
          `data:${(imageMessage.mimetype || "image/jpeg").split(";")[0]};base64,${buffer.toString("base64")}`,
        );
        images = [imageUrl];
      } else if (audioMessage) {
        const buffer = await downloadWhatsAppMedia(audioMessage, "audio");
        const normalizedAudio = await convertAudioToWhatsAppFormat(
          buffer,
          audioMessage.mimetype?.includes("ogg") ? "ogg" : "webm",
        );
        audio = await uploadAudio(
          `data:audio/ogg;base64,${normalizedAudio.toString("base64")}`,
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
        `INSERT INTO Messages
          (sender_phone, receiver_phone, text, type, audio, files, images, client_message_id, whatsapp_message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
        [
          sender,
          receiver,
          text,
          type,
          audio,
          files ? JSON.stringify(files) : null,
          images ? JSON.stringify(images) : null,
          id,
          id,
        ],
      );
      if (result.affectedRows === 0) continue;
      const message = {
        id: result.insertId,
        senderPhone: sender,
        receiverPhone: receiver,
        text,
        type,
        audio,
        files,
        images,
        videos: null,
        whatsappMessageId: id,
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
        whatsappMessageId: id,
        contactName,
        fromMe: Boolean(msg.key.fromMe),
      });
      if (!msg.key.fromMe && notifyForIncoming) {
        const notificationBody = text.trim()
          || (type === "audio"
            ? "Te envió un audio"
            : type === "image"
              ? "Te envió una foto"
              : documentMessage
              ? `Te envió un archivo${documentMessage.fileName ? `: ${documentMessage.fileName}` : ""}`
              : "Tienes un mensaje nuevo");

        try {
          // Determinar workspace del contacto (si existe) para aplicar la configuración correcta
          const [contactRows] = await pool.execute(
            `SELECT workspace FROM Contacts WHERE user_phone = ? AND contact_phone = ? LIMIT 1`,
            [owner, sender],
          );
          const contactWorkspace = (contactRows[0] && contactRows[0].workspace) || "personal";

          // Obtener configuración de notificaciones para ese workspace
          const [settingsRows] = await pool.execute(
            `SELECT enabled, days, start_time AS startTime, end_time AS endTime,
                    time_zone AS timeZone
             FROM NotificationSettings
             WHERE user_phone = ? AND workspace = ? LIMIT 1`,
            [owner, contactWorkspace],
          );

          const row = settingsRows?.[0];
          const settings = row
            ? {
                enabled: Boolean(row.enabled),
                days: row.days ? row.days.split(",") : [],
                startTime: row.startTime,
                endTime: row.endTime,
                timeZone: row.timeZone || "UTC",
              }
            : getDefaultNotificationSchedule(contactWorkspace);
          const shouldSendPush = isWithinNotificationSchedule(settings);

          if (shouldSendPush) {
            void sendPushNotification({
              userId,
              title: contactName || sender,
              body: Array.from(notificationBody).slice(0, 180).join(""),
              conversationId: sender,
              workspace: contactWorkspace,
            }).catch((error) => {
              console.error(
                `❌ [WhatsApp:${userId}] No se pudo enviar notificación push:`,
                error.message,
              );
            });
          }
        } catch (err) {
          console.error(`Error comprobando ajustes de notificaciones antes de enviar push: ${err.message}`);
        }
      }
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
export function setUserWhatsAppDeliveryProcessor(processor) {
  pendingDeliveryProcessor = processor;
}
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
  const history = disconnectHistory.get(String(userId));
  return {
    status: s.status,
    qr: s.qr,
    pairingCode: s.pairingCode || null,
    error: s.error || null,
    pairingExpired: Boolean(s.pairingExpired) && s.status !== "connected",
    ownerPhone: s.ownerPhone || null,
    reconnectAttempts: s.reconnectAttempts || 0,
    lastDisconnect: history ? {
      code: history.lastCode,
      reason: history.lastReason,
      error: history.lastError,
      timestamp: history.lastTimestamp,
      totalAttempts: history.count,
    } : null,
  };
}
export async function ensureUserWhatsApp(userId, expectedPhone = null) {
  return start(userId, expectedPhone);
}

export async function requestUserWhatsAppPairingCode(userId, expectedPhone = null) {
  const id = String(userId);
  const current = stateFor(id);
  if (current.status === "connected") throw new Error("WhatsApp ya está conectado.");

  // 3) PROTECCIÓN: si hay una vinculación en curso (incluye el reinicio 515),
  //    NO borrar credenciales ni reiniciar; esperar a que termine.
  if (current.linking) {
    throw new Error("Vinculación en curso, espera unos segundos.");
  }

  // 1) RENOVACIÓN RÁPIDA: si ya hay una sesión esperando código con el socket
  //    vivo, pedimos un código nuevo al MISMO socket. Así no hay logout ni
  //    reconexión y la renovación automática es instantánea.
  if (current.status === "waiting_pairing_code" && current.socket && current.ownerPhone) {
    try {
      const fresh = await current.socket.requestPairingCode(current.ownerPhone.replace("+", ""));
      if (fresh) {
        current.pairingCode = fresh;
        current.pairingDone = true;
        current.qr = null;
        emit(id, { status: current.status, qr: null, pairingCode: fresh });
        console.log(`🔁 [WhatsApp:${id}] Código de vinculación renovado sin reconectar`);
        return fresh;
      }
    } catch (err) {
      console.log(`ℹ️ [WhatsApp:${id}] Renovación directa falló, se reconstruye sesión: ${err.message}`);
    }
  }

  // 2) RECONSTRUIR la sesión desde cero (cambio de método o socket caído)
  if (
    current.socket
    || current.status === "waiting_qr"
    || current.status === "connecting"
    || current.status === "waiting_pairing_code"
  ) {
    await logoutUserWhatsApp(id);
  }
  await start(id, expectedPhone, true);
  const deadline = Date.now() + 15000;
  let session = stateFor(id);
  while (!session.pairingCode && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    session = stateFor(id);
  }
  if (session.status === "phone_mismatch") {
    throw new Error(PHONE_MISMATCH_MESSAGE);
  }
  if (!session.pairingCode) {
    throw new Error("WhatsApp no respondió a tiempo. Reinicia la conexión e inténtalo de nuevo.");
  }
  return session.pairingCode;
}

export async function logoutUserWhatsApp(userId) {
  const id = String(userId); const s = stateFor(id);
  console.log(`🧹 [WhatsApp:${id}] Cerrando sesión (logoutUserWhatsApp)`);
  s.stopped = true;
  clearTimeout(s.timer);
  clearInterval(s.healthTimer);
  s.timer = null;
  s.healthTimer = null;
  try { await s.socket?.logout(); } catch (error) { /* socket may already be closed */ }
  await useMySQLAuthState(`user:${id}`).then((a) => a.clearAuth());
  sessions.delete(id);
  emit(id, { status: "disconnected", qr: null, pairingCode: null });
}
async function downloadRemoteMedia(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`No se pudo descargar el archivo (${response.status})`);
  const contentType = response.headers.get("content-type") || "";
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error("WhatsApp recibió un archivo vacío");
  const normalizedContentType = contentType.toLowerCase();
  return {
    buffer,
    extension: normalizedContentType.includes("ogg")
      ? "ogg"
      : normalizedContentType.includes("mp4")
        ? "m4a"
        : normalizedContentType.includes("mpeg")
          ? "mp3"
          : normalizedContentType.includes("wav")
            ? "wav"
            : "webm",
    contentType,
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
    // Si hay un pairing o un reinicio post-vinculación en curso, reconectar
    // aquí arrancaría un socket en modo pairing y pediría un código NUEVO sin
    // que nadie lo pida. En ese caso solo avisamos, sin tocar la sesión.
    if (s.pairingMode || s.linking) {
      const error = new Error("WhatsApp se está vinculando; el mensaje quedará pendiente.");
      error.code = "WHATSAPP_NOT_READY";
      throw error;
    }
    s.socket = null;
    s.connecting = false;
    scheduleReconnect(String(userId), s);
    const error = new Error("WhatsApp perdió la conexión; el mensaje quedará pendiente.");
    error.code = "WHATSAPP_NOT_READY";
    throw error;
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
  if (type === "image") {
    const imageUrl = payload.images?.[0];
    if (typeof imageUrl !== "string" || !imageUrl.startsWith("http")) {
      throw new Error("No hay una imagen cargada disponible para enviar por WhatsApp.");
    }
    const remoteImage = await downloadRemoteMedia(imageUrl);
    return s.socket.sendMessage(jid, {
      image: remoteImage.buffer,
      mimetype: remoteImage.contentType || "image/jpeg",
      ...(text ? { caption: text } : {}),
    });
  }
  if (type === "audio" && payload.audio) {
    const remoteAudio = await downloadRemoteMedia(payload.audio);
    const audio = await convertAudioToWhatsAppFormat(
      remoteAudio.buffer,
      remoteAudio.extension,
    );
    const seconds = await getOggDurationSeconds(audio);
    console.log(
      `🎤 [WhatsApp:${userId}] Audio convertido: origen=${remoteAudio.extension}/${remoteAudio.buffer.length}B ` +
      `→ ogg/opus ${audio.length}B, ${seconds}s`,
    );
    const sent = await s.socket.sendMessage(jid, {
      audio,
      mimetype: "audio/ogg; codecs=opus",
      ptt: true,
      seconds,
    });
    const am = sent?.message?.audioMessage;
    console.log(
      `🎤 [WhatsApp:${userId}] Audio enviado: id=${sent?.key?.id} mimetype=${am?.mimetype} ptt=${am?.ptt} ` +
      `seconds=${am?.seconds} fileLength=${am?.fileLength} waveform=${am?.waveform ? am.waveform.length + "B" : "no"} ` +
      `url=${am?.url ? "sí" : "NO"} directPath=${am?.directPath ? "sí" : "NO"}`,
    );
    return sent;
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

/**
 * Al arrancar el servidor, reactiva todas las sesiones de WhatsApp ya vinculadas
 * (credenciales guardadas en MySQL) para recibir mensajes aunque el usuario no
 * abra la app. Se escalona para no abrir decenas de sockets a la vez.
 */
export async function restoreSavedUserSessions({ staggerMs = 2000 } = {}) {
  let rows;
  try {
    [rows] = await pool.execute(
      `SELECT session_id, data_value FROM WhatsAppAuth
       WHERE data_key = 'creds' AND session_id LIKE 'user:%'`,
    );
  } catch (error) {
    console.error("❌ No se pudieron leer las sesiones de WhatsApp guardadas:", error.message);
    return 0;
  }
  const linked = [];
  for (const row of rows) {
    try {
      const creds = JSON.parse(row.data_value);
      if (creds?.me?.id) linked.push(row.session_id.slice("user:".length));
    } catch {
      /* credenciales ilegibles: se ignoran */
    }
  }
  console.log(`♻️ Restaurando ${linked.length} sesión(es) de WhatsApp vinculadas…`);
  linked.forEach((userId, index) => {
    setTimeout(() => {
      stateFor(userId).everConnected = true;
      start(userId, null, false).catch((error) => {
        console.error(`❌ No se pudo restaurar WhatsApp del usuario ${userId}:`, error.message);
      });
    }, index * staggerMs);
  });
  return linked.length;
}
