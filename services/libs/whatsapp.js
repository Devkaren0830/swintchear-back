import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import { useMySQLAuthState } from "./whatsappAuthState.js";

let sock = null;
let io = null; // Instancia de Socket.io para emitir estados al frontend
let qrCode = null;
let connectionStatus = "disconnected";
let connecting = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;

// ── Anti-detección: cola de mensajes y rate limiting global ──
const messageQueue = [];
let isProcessingQueue = false;
let lastMessageTime = 0;

// Rate limits global (todos los números)
const GLOBAL_LIMIT = {
  maxPerMinute: 5,
  maxPerHour: 30,
  maxPerDay: 200,
  minDelayMs: 3000, // mínimo 3 segundos entre mensajes
  maxDelayMs: 8000, // máximo 8 segundos entre mensajes
};

// Rate limits para números nuevos (sin conversación previa)
const NEW_NUMBER_LIMIT = {
  maxPerHour: 20,  // aumentado para códigos de verificación
  maxPerDay: 50,   // aumentado para códigos de verificación
  cooldownMs: 30000, // 30 segundos (era 60s)
};

const messageTimestamps = [];
const newNumberTimestamps = new Map(); // phone -> [timestamps]
const verifiedNumbers = new Set(); // Cache de números verificados recientemente
const lidToPhoneCache = new Map(); // LID -> phone (para tracking de verificación)

function canSendMessage() {
  const now = Date.now();
  const oneMinuteAgo = now - 60000;
  const oneHourAgo = now - 3600000;
  const oneDayAgo = now - 86400000;

  // Limpiar timestamps viejos
  while (messageTimestamps.length > 0 && messageTimestamps[0] < oneDayAgo) {
    messageTimestamps.shift();
  }

  const lastMinute = messageTimestamps.filter((t) => t > oneMinuteAgo).length;
  const lastHour = messageTimestamps.filter((t) => t > oneHourAgo).length;
  const lastDay = messageTimestamps.length;

  if (lastMinute >= GLOBAL_LIMIT.maxPerMinute) {
    return {
      allowed: false,
      reason: `Límite por minuto (${GLOBAL_LIMIT.maxPerMinute})`,
      waitMs: 60000,
    };
  }
  if (lastHour >= GLOBAL_LIMIT.maxPerHour) {
    return {
      allowed: false,
      reason: `Límite por hora (${GLOBAL_LIMIT.maxPerHour})`,
      waitMs: 3600000,
    };
  }
  if (lastDay >= GLOBAL_LIMIT.maxPerDay) {
    return {
      allowed: false,
      reason: `Límite diario (${GLOBAL_LIMIT.maxPerDay})`,
      waitMs: 86400000,
    };
  }

  return { allowed: true };
}

function getRandomDelay() {
  return (
    GLOBAL_LIMIT.minDelayMs +
    Math.random() * (GLOBAL_LIMIT.maxDelayMs - GLOBAL_LIMIT.minDelayMs)
  );
}

/**
 * Verifica el rate limiting para números nuevos (sin conversación previa).
 * @param {string} phone - Número de teléfono
 * @returns {{ allowed: boolean, reason?: string, waitMs?: number }}
 */
function checkNewNumberLimit(phone) {
  const now = Date.now();
  const timestamps = newNumberTimestamps.get(phone) || [];

  // Limpiar timestamps viejos (> 24 horas)
  const oneDayAgo = now - 86400000;
  const oneHourAgo = now - 3600000;
  const recentTimestamps = timestamps.filter((t) => t > oneDayAgo);

  // Verificar cooldown entre mensajes al mismo número
  const lastMessage = recentTimestamps[recentTimestamps.length - 1];
  if (lastMessage && now - lastMessage < NEW_NUMBER_LIMIT.cooldownMs) {
    const waitMs = NEW_NUMBER_LIMIT.cooldownMs - (now - lastMessage);
    return {
      allowed: false,
      reason: `Cooldown para número nuevo (espera ${Math.ceil(waitMs / 1000)}s)`,
      waitMs,
    };
  }

  // Verificar límite por hora
  const lastHour = recentTimestamps.filter((t) => t > oneHourAgo);
  if (lastHour.length >= NEW_NUMBER_LIMIT.maxPerHour) {
    return {
      allowed: false,
      reason: `Límite de mensajes por hora a números nuevos (${NEW_NUMBER_LIMIT.maxPerHour})`,
      waitMs: 3600000,
    };
  }

  // Verificar límite diario
  if (recentTimestamps.length >= NEW_NUMBER_LIMIT.maxPerDay) {
    return {
      allowed: false,
      reason: `Límite diario de mensajes a números nuevos (${NEW_NUMBER_LIMIT.maxPerDay})`,
      waitMs: 86400000,
    };
  }

  return { allowed: true };
}

/**
 * Registra un envío a número nuevo para rate limiting.
 * @param {string} phone - Número de teléfono
 */
function recordNewNumberSend(phone) {
  const now = Date.now();
  const timestamps = newNumberTimestamps.get(phone) || [];
  timestamps.push(now);

  // Mantener solo últimos 24 horas
  const oneDayAgo = now - 86400000;
  const cleaned = timestamps.filter((t) => t > oneDayAgo);
  newNumberTimestamps.set(phone, cleaned);
}

/**
 * Marca un número como verificado (tiene conversación previa).
 * @param {string} phone - Número de teléfono
 */
function markNumberAsVerified(phone) {
  verifiedNumbers.add(phone);
}

/**
 * Verifica si un número ya tiene conversación previa.
 * @param {string} phone - Número de teléfono
 * @returns {boolean}
 */
function isNumberVerified(phone) {
  return verifiedNumbers.has(phone);
}

/**
 * Resuelve el JID correcto para un número de teléfono.
 * Intenta obtener el LID (Linked Identity) si WhatsApp migró el número,
 * y cae en fallback al formato clásico @s.whatsapp.net.
 * @param {string} phoneNumber - Número de teléfono
 * @returns {Promise<string>} JID resuelto
 */
async function resolverJidCorrecto(phoneNumber) {
  const numero = phoneNumber.replace(/[^0-9]/g, "");
  const pnJid = `${numero}@s.whatsapp.net`;

  try {
    if (sock?.signalRepository?.lidMapping?.getLIDForPN) {
      const lid = await sock.signalRepository.lidMapping.getLIDForPN(pnJid);
      if (lid) {
        console.log(`🔗 [WhatsApp] Número ${numero} migrado a LID: ${lid}`);
        // Cache para que isNumberVerified funcione con LIDs también
        lidToPhoneCache.set(lid, numero);
        markNumberAsVerified(numero);
        return lid;
      }
    }
  } catch (err) {
    console.log(
      `ℹ️ [WhatsApp] No se encontró LID para ${numero}, usando JID normal`,
    );
  }

  return pnJid;
}

function getLogger() {
  return pino({ level: "silent" });
}

function getReconnectDelay(attempts) {
  // Backoff exponencial: 5s, 10s, 20s, 40s, 60s (máximo)
  return Math.min(5000 * Math.pow(2, attempts), 60000);
}

async function initWhatsApp() {
  if (connecting) {
    console.log("⚠️ Ya hay una conexión de WhatsApp en curso, ignorando...");
    return;
  }

  connecting = true;

  try {
    const { state, saveCreds } = await useMySQLAuthState();
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: true,
      logger: getLogger(),
      // Browser realista para evitar detección
      browser: ["Chrome", "Desktop", "120.0.0.0"],
      markOnlineOnConnect: false,
      // Generar ID único por sesión para no parecer bot
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
      // Intervalo de keepalive para mantener conexión estable
      keepAliveIntervalMs: 30000,
    });

    sock.ev.on("creds.update", saveCreds);

    // Marcar números como verificados cuando recibimos mensajes de ellos
    sock.ev.on("messages.upsert", ({ messages }) => {
      for (const msg of messages) {
        if (msg.key?.remoteJid && !msg.key?.remoteJid?.endsWith("@g.us")) {
          const remoteJid = msg.key.remoteJid;

          // Manejar JIDs LID (Linked Identity)
          if (remoteJid.endsWith("@lid")) {
            markNumberAsVerified(remoteJid);
            console.log(`🔗 [WhatsApp] Mensaje recibido de LID: ${remoteJid}`);
            continue;
          }

          // Manejar JIDs PN clásicos (@s.whatsapp.net)
          const phone = remoteJid.replace("@s.whatsapp.net", "");
          if (phone && /^\d+$/.test(phone)) {
            markNumberAsVerified(phone);
          }
        }
      }
    });

    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        qrCode = qr;
        connectionStatus = "waiting_qr";
        reconnectAttempts = 0; // Reset al recibir QR
        console.log("\n📱 Escanea el QR code con tu WhatsApp:\n");
      }

      if (connection === "close") {
        const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;

        console.log(
          `❌ Conexión cerrada. Razón: ${DisconnectReason[statusCode] || statusCode}`,
        );

        connectionStatus = "disconnected";
        qrCode = null;
        sock = null;
        connecting = false;

        // connectionReplaced (401): otra instancia ya está conectada
        // No reconectar automáticamente, solo informar
        if (statusCode === DisconnectReason.connectionReplaced) {
          console.log(
            "⚠️ Otra instancia de WhatsApp ya está conectada con estas credenciales.",
          );
          console.log("   Cierra la otra sesión y vuelve a escanear el QR.");
          return;
        }

        // loggedOut: sesión cerrada, necesita nuevo QR
        if (statusCode === DisconnectReason.loggedOut) {
          console.log("🔑 Sesión cerrada. Necesitas escanear el QR de nuevo.");
          return;
        }

        // Otros errores: reconectar con backoff exponencial
        if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          const delay = getReconnectDelay(reconnectAttempts);
          console.log(
            `🔄 Reconectando en ${delay / 1000}s (intento ${reconnectAttempts + 1}/${MAX_RECONNECT_ATTEMPTS})...`,
          );
          reconnectAttempts++;
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => initWhatsApp(), delay);
        } else {
          console.log(
            "❌ Máximo de intentos de reconexión alcanzado. Espera un momento o reinicia el servidor.",
          );
        }
      }

      if (connection === "open") {
        connectionStatus = "connected";
        qrCode = null;
        connecting = false;
        reconnectAttempts = 0;
        console.log("✅ WhatsApp conectado correctamente");
      }
    });

    return sock;
  } catch (err) {
    console.error("❌ Error iniciando WhatsApp:", err);
    connecting = false;
    throw err;
  }
}

function getSock() {
  return sock;
}

function getQR() {
  return qrCode;
}

function getConnectionStatus() {
  return connectionStatus;
}

/**
 * Registra la instancia de Socket.io para emitir eventos al frontend.
 * @param {import("socket.io").Server} socketIO
 */
function setSocketIO(socketIO) {
  io = socketIO;
}

/**
 * Espera el status de un mensaje por keyId.
 * @param {string} keyId - ID del mensaje
 * @param {number} timeoutMs - Timeout en ms
 * @returns {Promise<number>} status (0=ERROR, 1=PENDING, 2=SERVER_ACK, 3=DELIVERY_ACK, 4=READ)
 */
function waitForStatus(keyId, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let resolved = false;
    const handler = (updates) => {
      for (const { key, update: msgUpdate } of updates) {
        if (key?.id === keyId && msgUpdate.status !== undefined && !resolved) {
          resolved = true;
          sock?.ev?.off("messages.update", handler);
          resolve(msgUpdate.status);
        }
      }
    };
    sock.ev.on("messages.update", handler);
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        sock?.ev?.off("messages.update", handler);
        resolve(0); // ERROR si no llega status
      }
    }, timeoutMs);
  });
}

/**
 * Envía mensaje con reintento automático.
 * Si el primer intento da ERROR (status 0), reintenta después de 2s.
 * @param {string} jid - JID del destinatario
 * @param {string} message - Texto del mensaje
 * @param {number} maxRetries - Máximo de reintentos
 * @returns {Promise<object>} resultado de sendMessage
 */
async function sendWithRetry(jid, message, maxRetries = 2) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const result = await sock.sendMessage(jid, { text: message });
    const status = await waitForStatus(result.key.id, 5000);

    if (status !== 0) {
      return { result, finalStatus: status };
    }

    console.log(
      `⚠️ [WhatsApp] Intento ${attempt + 1} falló (ERROR), reintentando...`,
    );
    await sleep(2000);
  }
  throw new Error("No se pudo entregar el mensaje tras varios intentos");
}

const MESSAGE_STATUS = {
  1: "pendiente (PENDING)",
  2: "recibido por tu teléfono (SERVER_ACK) ✅",
  3: "entregado al destinatario (DELIVERY_ACK) ✅",
  4: "leído (READ)",
};

/**
 * Envía un mensaje de texto con protección anti-detección.
 * Usa cola de mensajes con delays aleatorios para simular comportamiento humano.
 * @param {string} phone - Número de teléfono del destinatario
 * @param {string} message - Texto del mensaje
 * @param {string} [senderPhone] - Número del remitente (para emitir estado)
 */
async function sendWhatsAppMessage(phone, message, senderPhone = null, isOTP = false) {
  if (!sock || connectionStatus !== "connected") {
    throw new Error("WhatsApp no está conectado");
  }

  // Verificar rate limit global (solo si no es OTP)
  if (!isOTP) {
    const limitCheck = canSendMessage();
    if (!limitCheck.allowed) {
      console.log(`⛔ [WhatsApp] Bloqueado: ${limitCheck.reason}`);
      throw new Error(
        `Límite de envío alcanzado: ${limitCheck.reason}. Intenta en ${Math.ceil(limitCheck.waitMs / 60000)} min.`,
      );
    }
  }

  return new Promise((resolve, reject) => {
    messageQueue.push({
      phone,
      message,
      senderPhone,
      isOTP,
      resolve,
      reject,
      timestamp: Date.now(),
    });
    processQueue();
  });
}

async function processQueue() {
  if (isProcessingQueue || messageQueue.length === 0) return;

  isProcessingQueue = true;

  while (messageQueue.length > 0) {
    const item = messageQueue.shift();

    // Si el mensaje lleva más de 30 segundos en cola, descartarlo
    if (Date.now() - item.timestamp > 30000) {
      item.reject(new Error("Mensaje expirado en la cola"));
      continue;
    }

    // Delay aleatorio entre mensajes
    const timeSinceLastMessage = Date.now() - lastMessageTime;
    const delay = Math.max(0, getRandomDelay() - timeSinceLastMessage);

    if (delay > 0) {
      console.log(
        `⏳ [WhatsApp] Esperando ${(delay / 1000).toFixed(1)}s antes del siguiente mensaje...`,
      );
      await sleep(delay);
    }

    try {
      const phoneNumber = item.phone.replace(/[^0-9]/g, "");
      const jid = await resolverJidCorrecto(phoneNumber);

      // Verificar rate limiting para números nuevos (saltar si es OTP)
      const isNewNumber = !item.isOTP && !isNumberVerified(item.phone);
      if (isNewNumber) {
        const newNumberCheck = checkNewNumberLimit(item.phone);
        if (!newNumberCheck.allowed) {
          console.log(
            `⛔ [WhatsApp] Número nuevo bloqueado: ${newNumberCheck.reason}`,
          );
          item.reject(new Error(`Número nuevo: ${newNumberCheck.reason}`));
          continue;
        }
      }

      // Forzar creación de sesión con contacto nuevo
      await sock.presenceSubscribe(jid);
      await sock.sendPresenceUpdate("available", jid);

      // Assert session para forzar handshake
      try {
        await sock.assertSessions([jid], true);
      } catch (e) {
        console.log(
          `⚠️ [WhatsApp] assertSessions falló (no crítico): ${e.message}`,
        );
      }

      // Espera para que la sesión se establezca (4s para números nuevos)
      const delayMs = isNewNumber ? 4000 : 2000;
      await sleep(delayMs);

      // Enviar con reintento automático
      const { result, finalStatus } = await sendWithRetry(jid, item.message);
      const label = MESSAGE_STATUS[finalStatus] || `estado ${finalStatus}`;
      console.log(`📱 [WhatsApp] ${item.phone}: ${label}`);

      // Emitir estado final al frontend
      if (io && item.senderPhone) {
        io.to(item.senderPhone).emit("message_status", {
          keyId: result.key.id,
          phone: item.phone,
          status: finalStatus,
          statusLabel: label,
          timestamp: Date.now(),
        });
      }

      lastMessageTime = Date.now();
      messageTimestamps.push(lastMessageTime);

      // Registrar envío a número nuevo para rate limiting
      if (isNewNumber) {
        recordNewNumberSend(item.phone);
        console.log(
          `📝 [WhatsApp] Registrado envío a número nuevo: ${item.phone}`,
        );
      } else {
        // Marcar como verificado para no aplicar rate limiting estricto
        markNumberAsVerified(item.phone);
      }

      console.log(
        `✅ [WhatsApp] Mensaje enviado a ${item.phone} (JID: ${jid})`,
      );

      item.resolve(result);
    } catch (err) {
      console.error(
        `❌ [WhatsApp] Error enviando a ${item.phone}:`,
        err.message,
      );
      item.reject(err);
    }
  }

  isProcessingQueue = false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function logoutWhatsApp() {
  console.log("Cerrando sesión de WhatsApp...");
  clearTimeout(reconnectTimer);
  reconnectAttempts = 0;
  if (sock) {
    try {
      await sock.logout();
    } catch (err) {
      console.error("Error al hacer logout:", err);
    }
    sock = null;
  }
  connectionStatus = "disconnected";
  qrCode = null;
  connecting = false;

  try {
    const { clearAuth } = await useMySQLAuthState();
    await clearAuth();
    console.log("Sesión de WhatsApp eliminada de la base de datos.");
  } catch (err) {
    console.error("Error al limpiar auth de WhatsApp:", err);
  }

  // Reiniciar para pedir nuevo QR
  setTimeout(() => initWhatsApp(), 2000);
  return true;
}

function getQueueStatus() {
  return {
    queueLength: messageQueue.length,
    messagesLastMinute: messageTimestamps.filter((t) => t > Date.now() - 60000)
      .length,
    messagesLastHour: messageTimestamps.filter((t) => t > Date.now() - 3600000)
      .length,
    messagesLastDay: messageTimestamps.length,
    limits: GLOBAL_LIMIT,
  };
}

export {
  initWhatsApp,
  getSock,
  getQR,
  getConnectionStatus,
  sendWhatsAppMessage,
  logoutWhatsApp,
  getQueueStatus,
  setSocketIO,
  markNumberAsVerified,
};
