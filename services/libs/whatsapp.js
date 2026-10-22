import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  BufferJSON,
} from "@whiskeysockets/baileys";
import { randomUUID } from "node:crypto";
import { Boom } from "@hapi/boom";
import pino from "pino";
import { useMySQLAuthState } from "./whatsappAuthState.js";
import { sendAndWaitForMessageAck } from "./whatsappDelivery.js";
import {
  processIncomingWhatsAppMessage,
  markMessagesAsRead,
} from "./whatsappSync.js";
import pool from "./db.js";
import { normalizeWhatsAppPairingPhone } from "./whatsappPairingPhone.js";

let sock = null;
let io = null; // Instancia de Socket.io para emitir estados al frontend
let qrCode = null;
let connectionStatus = "disconnected";
let connecting = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 10; // Aumentado de 5 a 10

// ── Pairing code (sesión central) ──
let pairingCode = null;
let pairingMode = false;
let pairingRequested = false;
let pairingPhone = null;
let pairingDone = false;
let pairingFailure = null;
let pairingRequestId = null;
let credsSaving = Promise.resolve();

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
  maxPerHour: 20, // aumentado para códigos de verificación
  maxPerDay: 50, // aumentado para códigos de verificación
  cooldownMs: 30000, // 30 segundos (era 60s)
};

const messageTimestamps = [];
const newNumberTimestamps = new Map(); // phone -> [timestamps]
const verifiedNumbers = new Set(); // Cache de números verificados recientemente
const lidToPhoneCache = new Map(); // LID -> phone (para tracking de verificación)

// Número del usuario actual (se establece al conectar WhatsApp)
let currentUserPhone = null;

// Track last disconnect reason for debugging
let lastDisconnectReason = null;
let lastDisconnectCode = null;

/**
 * Extrae el número de teléfono de un JID de WhatsApp en formato E.164.
 * Maneja formatos como: 5491112345678@s.whatsapp.net, 5491112345678:15@s.whatsapp.net, etc.
 * Devuelve "+<dígitos>" porque Users.phone y socket.phone guardan E.164 con "+".
 * @param {string} jid - JID completo
 * @returns {string|null} Número E.164 o null
 */
function extractPhoneFromJid(jid) {
  if (!jid) return null;
  // Los LID son identificadores internos de WhatsApp, no teléfonos reales.
  if (
    jid.includes("@g.us") ||
    jid.includes("@lid") ||
    jid.includes("broadcast")
  ) {
    return null;
  }
  const base = jid.split("@")[0].split(":")[0];
  const phone = base.replace(/[^0-9]/g, "");
  return phone.length > 0 ? `+${phone}` : null;
}

/**
 * Obtiene el número del usuario actual de la sesión WhatsApp.
 * @returns {Promise<string|null>} Número del usuario o null
 */
async function getCurrentUserPhone() {
  if (currentUserPhone) {
    return currentUserPhone;
  }

  try {
    if (sock?.user?.id) {
      const phone = extractPhoneFromJid(sock.user.id);
      if (phone) {
        currentUserPhone = phone;
        return currentUserPhone;
      }
    }

    const [rows] = await pool.execute(
      "SELECT data_value FROM WhatsAppAuth WHERE data_key = 'creds' AND session_id = 'central' LIMIT 1",
    );

    if (rows.length > 0) {
      const creds = JSON.parse(rows[0].data_value, BufferJSON.reviver);
      const jid = creds?.me?.id || "";
      const phone = extractPhoneFromJid(jid);
      if (phone) {
        currentUserPhone = phone;
        return currentUserPhone;
      }
    }

    return null;
  } catch (error) {
    console.error(
      "❌ [WhatsApp] Error obteniendo número del usuario:",
      error.message,
    );
    return null;
  }
}

/**
 * Establece el número del usuario actual (para uso externo).
 * @param {string} phone - Número del usuario
 */
function setCurrentUserPhone(phone) {
  currentUserPhone = phone;
}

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
  // Backoff exponencial con jitter: 5s, 10s, 20s, 40s, 60s, 60s... (máximo 60s)
  // Agregar jitter aleatorio (±20%) para evitar thundering herd
  const baseDelay = Math.min(5000 * Math.pow(2, attempts), 60000);
  const jitter = baseDelay * 0.2 * (Math.random() * 2 - 1); // ±20%
  return Math.floor(baseDelay + jitter);
}

function scheduleWhatsAppReconnect(delay) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    initWhatsApp().catch((error) => {
      console.error("[WhatsApp] Reconnect initialization failed.", {
        requestId: pairingRequestId,
        errorName: error?.name,
        error: error?.message,
      });

      if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        if (io) {
          io.emit("whatsapp_error", {
            code: "MAX_RETRIES",
            message: "No se pudo restablecer la conexión de WhatsApp.",
          });
        }
        return;
      }

      const retryDelay = getReconnectDelay(reconnectAttempts);
      reconnectAttempts += 1;
      connectionStatus = "reconnecting";
      if (io) {
        io.emit("whatsapp_reconnecting", {
          attempt: reconnectAttempts,
          maxAttempts: MAX_RECONNECT_ATTEMPTS,
          delay: retryDelay,
        });
      }
      scheduleWhatsAppReconnect(retryDelay);
    });
  }, delay);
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
      printQRInTerminal: false,
      logger: getLogger(),
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
      // Generar ID único por sesión para no parecer bot
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
      // Intervalo de keepalive para mantener conexión estable - REDUCIDO a 15s
      keepAliveIntervalMs: 15000,
      // Timeouts más generosos para conexiones inestables
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      // Reintentar automáticamente en errores de red
      retryRequestDelayMs: 500,
      maxMsgRetryCount: 3,
    });

    let wasRegistered = state.creds.registered;
    sock.ev.on("creds.update", () => {
      const save = credsSaving.catch(() => {}).then(() => saveCreds());
      credsSaving = save;
      save.catch((error) => {
        console.error("[WhatsApp] Failed to persist central credentials.", {
          requestId: pairingRequestId,
          errorName: error?.name,
          error: error?.message,
        });
      });

      if (!wasRegistered && state.creds.registered) {
        console.info("[WhatsApp pairing] Baileys marked the central account as registered.", {
          requestId: pairingRequestId,
        });
      }
      wasRegistered = state.creds.registered;
    });

    // Procesar mensajes recibidos y sincronizar con la base de datos
    sock.ev.on("messages.upsert", async ({ messages }) => {
      for (const msg of messages) {
        if (msg.key?.remoteJid && !msg.key?.remoteJid?.endsWith("@g.us")) {
          let remoteJid = msg.key.remoteJid;

          // Manejar JIDs LID (Linked Identity): intentar resolver el número real.
          // Si no se puede resolver, recién ahí se descarta el mensaje.
          if (remoteJid.endsWith("@lid")) {
            let resolvedJid = null;

            // 1) Baileys suele traer el PN real en remoteJidAlt (sin costo, síncrono)
            const altJid = msg.key.remoteJidAlt;
            if (
              typeof altJid === "string" &&
              altJid.endsWith("@s.whatsapp.net")
            ) {
              resolvedJid = altJid;
            }

            // 2) Reversa LID -> PN usando el signalRepository de Baileys
            if (!resolvedJid) {
              try {
                if (sock?.signalRepository?.lidMapping?.getPNForLID) {
                  const pnJid =
                    await sock.signalRepository.lidMapping.getPNForLID(
                      remoteJid,
                    );
                  if (pnJid) {
                    resolvedJid = pnJid;
                  }
                }
              } catch (e) {
                console.log(
                  `ℹ️ [WhatsApp] No se pudo resolver LID ${remoteJid}: ${e.message}`,
                );
              }
            }

            if (!resolvedJid) {
              console.log(
                `⚠️ [WhatsApp] LID sin resolver, mensaje descartado: ${remoteJid}`,
              );
              continue;
            }

            // getPNForLID puede devolver el JID con sufijo de dispositivo
            // (573001234567:12@s.whatsapp.net) y whatsappSync.extractPhoneFromJid
            // NO lo elimina: sin esto el mensaje se guardaría con ":12" en sender_phone.
            resolvedJid = resolvedJid.replace(/:\d+@/, "@");
            console.log(
              `🔗 [WhatsApp] LID ${remoteJid} resuelto a ${resolvedJid}`,
            );

            markNumberAsVerified(resolvedJid);
            msg.key.remoteJid = resolvedJid; // para que processIncomingWhatsAppMessage reciba el número real
            remoteJid = resolvedJid; // el resto del bloque (phone, etc.) también ve el número real
          }

          // Manejar JIDs PN clásicos (@s.whatsapp.net)
          const phone = remoteJid.replace("@s.whatsapp.net", "");
          if (phone && /^\d+$/.test(phone)) {
            markNumberAsVerified(phone);
          }

          // Guardar mensaje y contacto en la base de datos
          try {
            // Obtener el número del usuario propietario de la sesión WhatsApp
            // Esto se puede obtener de las credenciales o de una variable global
            const userPhone = await getCurrentUserPhone();
            if (userPhone) {
              await processIncomingWhatsAppMessage(msg, sock, userPhone);
            } else {
              console.log(
                "⚠️ [WhatsApp] No se pudo determinar el número del usuario para guardar mensajes",
              );
            }
          } catch (error) {
            console.error(
              "❌ [WhatsApp] Error procesando mensaje recibido:",
              error.message,
            );
          }
        }
      }
    });

    // Sincronizar estado de lectura cuando se leen mensajes en WhatsApp
    sock.ev.on("messages.update", async (updates) => {
      try {
        const userPhone = await getCurrentUserPhone();
        if (!userPhone) return;

        for (const { key, update } of updates) {
          // Solo procesar actualizaciones de estado de lectura
          if (update.status === 4 || update.status === 3) {
            // READ o DELIVERY_ACK
            const remoteJid = key.remoteJid;

            // Ignorar mensajes de grupo
            if (remoteJid?.endsWith("@g.us")) continue;

            // Marcar mensaje como leído en la base de datos
            const senderPhone = remoteJid
              ?.replace("@s.whatsapp.net", "")
              ?.replace("@lid", "");
            if (senderPhone && key.id) {
              try {
                await pool.execute(
                  "UPDATE Messages SET is_read = 1 WHERE sender_phone = ? AND receiver_phone = ? AND client_message_id = ?",
                  [senderPhone, userPhone, key.id],
                );

                // Notificar al frontend sobre el cambio de estado
                if (io) {
                  io.to(userPhone).emit("message_status_update", {
                    messageId: key.id,
                    senderPhone,
                    status: update.status,
                    isRead: update.status === 4,
                  });
                }
              } catch (dbError) {
                console.log(
                  `ℹ️ [WhatsApp] No se pudo actualizar estado del mensaje: ${dbError.message}`,
                );
              }
            }
          }
        }
      } catch (error) {
        console.error(
          "❌ [WhatsApp] Error sincronizando estados de lectura:",
          error.message,
        );
      }
    });

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr, isNewLogin } = update;

      // Log detallado de cada actualización de conexión
      console.log(`🔄 [WhatsApp] Connection update:`, {
        connection,
        hasQr: !!qr,
        isNewLogin,
        pairingMode,
        pairingRequested,
        pairingRequestId,
        credentialsRegistered: state.creds.registered,
        lastDisconnectError: lastDisconnect?.error?.message,
        lastDisconnectCode: lastDisconnect?.error?.output?.statusCode,
      });

      if (qr && !pairingMode) {
        qrCode = qr;
        connectionStatus = "waiting_qr";
        reconnectAttempts = 0; // Reset al recibir QR
        lastDisconnectReason = null;
        lastDisconnectCode = null;
        console.log("\n📱 Escanea el QR code con tu WhatsApp:\n");

        // Emitir QR al frontend si hay socket.io
        if (io) {
          io.emit("whatsapp_qr", { qr: qrCode });
        }
      }

      // Pedir el código cuando llega el QR en modo pairing (una sola vez)
      if (qr && pairingMode && !pairingRequested) {
        pairingRequested = true;
        const pairingSocket = sock;
        const requestId = pairingRequestId;
        console.info("[WhatsApp pairing] Challenge received; requesting device code.", {
          requestId,
          status: connectionStatus,
        });
        try {
          const code = await sock.requestPairingCode(
            pairingPhone.slice(1),
          );
          if (sock !== pairingSocket || !pairingMode) {
            console.warn("[WhatsApp pairing] Ignoring a stale code response.", {
              requestId,
            });
            return;
          }
          pairingCode = code;
          pairingDone = true;
          qrCode = null;
          connectionStatus = "waiting_pairing_code";
          connecting = false;
          pairingFailure = null;
          console.info("[WhatsApp pairing] Device code generated successfully.", {
            requestId,
            codeLength: code?.length ?? 0,
            status: connectionStatus,
          });
          if (io) {
            io.emit("whatsapp_pairing_code", { pairingCode });
          }
        } catch (error) {
          pairingRequested = false;
          pairingMode = false;
          connectionStatus = "disconnected";
          pairingFailure = error;
          connecting = false;
          console.error(
            "[WhatsApp pairing] Baileys rejected the device-code request.",
            {
              requestId,
              errorName: error?.name,
              error: error?.message,
              status: connectionStatus,
            },
          );
          if (io) {
            io.emit("whatsapp_error", {
              code: "PAIRING_ERROR",
              message: `No se pudo generar el código: ${error.message}`,
            });
          }
        }
      }

      if (connection === "close") {
        const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
        const reason = DisconnectReason[statusCode] || statusCode;
        const errorMsg =
          lastDisconnect?.error?.message || "Sin mensaje de error";

        lastDisconnectReason = reason;
        lastDisconnectCode = statusCode;

        console.log(
          `❌ [WhatsApp] Conexión cerrada. Código: ${statusCode} (${reason}). Error: ${errorMsg}`,
        );
        if (pairingMode) {
          console.warn("[WhatsApp pairing] Socket closed during device linking.", {
            requestId: pairingRequestId,
            statusCode,
            reason,
            pairingCodeIssued: Boolean(pairingCode),
            pairingCompleted: pairingDone,
          });
          if (!pairingDone) {
            pairingFailure = new Error(
              `WhatsApp cerró la conexión antes de emitir un código (status ${statusCode ?? "unknown"}).`,
            );
          }
        }

        connectionStatus = "disconnected";
        qrCode = null;
        sock = null;
        connecting = false;

        // connectionReplaced (401): otra instancia ya está conectada
        // No reconectar automáticamente, solo informar
        if (statusCode === DisconnectReason.connectionReplaced) {
          console.log(
            "⚠️ [WhatsApp] Otra instancia de WhatsApp ya está conectada con estas credenciales.",
          );
          console.log(
            "   Cierra la otra sesión (Dispositivos vinculados en WhatsApp) y vuelve a escanear el QR.",
          );

          if (io) {
            io.emit("whatsapp_error", {
              code: "CONNECTION_REPLACED",
              message:
                "Otra sesión de WhatsApp está activa. Cierra la sesión anterior desde tu teléfono.",
            });
          }
          return;
        }

        // loggedOut: sesión cerrada, necesita nuevo QR
        if (statusCode === DisconnectReason.loggedOut) {
          console.log(
            "🔑 [WhatsApp] Sesión cerrada (loggedOut). Necesitas escanear el QR de nuevo.",
          );

          if (io) {
            io.emit("whatsapp_error", {
              code: "LOGGED_OUT",
              message: "Sesión expirada. Escanea el QR nuevamente.",
            });
          }
          return;
        }

        // restartRequired (515) - normal tras vincular por código
        if (statusCode === DisconnectReason.restartRequired) {
          console.log(
            "🔁 [WhatsApp] Reinicio requerido tras vincular, reconectando...",
          );
          try {
            await credsSaving;
            console.info("[WhatsApp pairing] Credentials persisted before post-pairing restart.", {
              requestId: pairingRequestId,
              credentialsRegistered: state.creds.registered,
            });
          } catch (error) {
            pairingFailure = error;
            pairingMode = false;
            pairingDone = false;
            connectionStatus = "disconnected";
            console.error("[WhatsApp pairing] Could not persist credentials before restart.", {
              requestId: pairingRequestId,
              errorName: error?.name,
              error: error?.message,
            });
            return;
          }
          pairingMode = false;
          pairingRequested = false;
          pairingCode = null;
          connecting = false;
          connectionStatus = "connecting";
          if (io) {
            io.emit("whatsapp_status", { status: "connecting" });
          }
          scheduleWhatsAppReconnect(1500);
          return;
        }

        // Si estaba en modo pairing y se cerró sin 515, el código expiró
        if (pairingMode && !pairingDone) {
          console.log(
            "⌛ [WhatsApp] Código expirado o socket cerrado sin vincular.",
          );
          pairingMode = false;
          pairingRequested = false;
          pairingCode = null;
          connectionStatus = "disconnected";
          if (io) {
            io.emit("whatsapp_error", {
              code: "PAIRING_EXPIRED",
              message: "El código expiró. Genera uno nuevo.",
            });
          }
          return;
        }

        // Si el vinculamiento fue exitoso (pairingDone), salir del modo pairing
        if (pairingMode && pairingDone) {
          pairingMode = false;
          pairingRequested = false;
          pairingCode = null;
          pairingDone = false;
        }

        // Timed out / connection lost - estos SÍ deben reconectar
        const shouldReconnect =
          [
            DisconnectReason.connectionLost,
            DisconnectReason.connectionClosed,
            DisconnectReason.timedOut,
            DisconnectReason.restartsRequired,
          ].includes(statusCode) || statusCode === undefined;

        // Otros errores: reconectar con backoff exponencial
        if (shouldReconnect && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          const delay = getReconnectDelay(reconnectAttempts);
          console.log(
            `🔄 [WhatsApp] Reconectando en ${(delay / 1000).toFixed(1)}s (intento ${reconnectAttempts + 1}/${MAX_RECONNECT_ATTEMPTS})...`,
          );
          reconnectAttempts++;
          clearTimeout(reconnectTimer);
          scheduleWhatsAppReconnect(delay);

          if (io) {
            io.emit("whatsapp_reconnecting", {
              attempt: reconnectAttempts,
              maxAttempts: MAX_RECONNECT_ATTEMPTS,
              delay: delay,
            });
          }
        } else if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
          console.log(
            "❌ [WhatsApp] Máximo de intentos de reconexión alcanzado. Espera un momento o reinicia el servidor.",
          );

          if (io) {
            io.emit("whatsapp_error", {
              code: "MAX_RETRIES",
              message:
                "Máximos intentos de reconexión alcanzados. Reinicia el servidor.",
            });
          }
        }
      }

      if (connection === "open") {
        if (pairingMode && !state.creds.registered) {
          console.info("[WhatsApp pairing] Initial socket opened; waiting for device confirmation.", {
            requestId: pairingRequestId,
          });
          return;
        }

        const linkedPhone = extractPhoneFromJid(sock?.user?.id);
        if (pairingMode && linkedPhone && linkedPhone !== pairingPhone) {
          pairingFailure = new Error(
            "WhatsApp vinculó un número distinto al indicado. Comprueba el teléfono e inténtalo de nuevo.",
          );
          console.error("[WhatsApp pairing] Linked account number does not match requested phone.", {
            requestId: pairingRequestId,
            requestedPhone: `${pairingPhone.slice(0, 3)}${"*".repeat(Math.max(0, pairingPhone.length - 5))}${pairingPhone.slice(-2)}`,
            linkedPhone: `${linkedPhone.slice(0, 3)}${"*".repeat(Math.max(0, linkedPhone.length - 5))}${linkedPhone.slice(-2)}`,
          });
          await logoutWhatsApp(false);
          return;
        }

        connectionStatus = "connected";
        qrCode = null;
        connecting = false;
        reconnectAttempts = 0;
        lastDisconnectReason = null;
        lastDisconnectCode = null;
        pairingMode = false;
        pairingRequested = false;
        pairingCode = null;
        pairingDone = false;
        console.log("✅ [WhatsApp] Conectado correctamente");

        // Establecer el número del usuario actual cuando se conecta
        try {
          const userPhone = await getCurrentUserPhone();
          if (userPhone) {
            console.log(
              `📱 [WhatsApp] Sesión activa para número: ${userPhone}`,
            );
          }
        } catch (error) {
          console.error(
            "❌ [WhatsApp] Error obteniendo número del usuario:",
            error.message,
          );
        }

        if (io) {
          io.emit("whatsapp_connected", { phone: await getCurrentUserPhone() });
        }
      }

      // Manejar nuevo login (útil para detectar cuando se vincula un nuevo dispositivo)
      if (isNewLogin) {
        console.log("🔑 [WhatsApp] Nuevo login detectado - sesión fresca");
      }
    });

    return sock;
  } catch (err) {
    console.error("❌ [WhatsApp] Error iniciando WhatsApp:", err);
    connecting = false;
    connectionStatus = "disconnected";
    qrCode = null;
    if (pairingMode) pairingFailure = err;
    if (io) io.emit("whatsapp_status", { status: "disconnected" });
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
  // whatsappSync.js notifica mensajes con `global.io`; sin esta asignación el
  // emit nunca se ejecutaba (y `new_whatsapp_message` era código muerto).
  global.io = socketIO;
}

function getPairingCode() {
  return pairingCode;
}

/**
 * Genera un código de vinculación (pairing code) para la sesión central.
 * @param {string} phone - Número E.164 con código de país (ej: +573001234567)
 * @returns {Promise<string>} Código de vinculación
 */
async function requestCentralPairingCode(phone, correlationId = randomUUID()) {
  const requestId = correlationId;
  const startedAt = Date.now();
  const normalizedPhone = normalizeWhatsAppPairingPhone(phone);
  const digits = normalizedPhone.slice(1);
  const maskedPhone = `${normalizedPhone.slice(0, 3)}${"*".repeat(Math.max(0, digits.length - 5))}${digits.slice(-2)}`;
  pairingRequestId = requestId;
  pairingFailure = null;
  console.info("[WhatsApp pairing] Admin requested a device code.", {
    requestId,
    phone: maskedPhone,
    digitCount: digits.length,
    currentStatus: connectionStatus,
    socketAvailable: Boolean(sock),
  });

  if (connectionStatus === "connected") {
    console.warn("[WhatsApp pairing] Request rejected because the central account is already connected.", {
      requestId,
    });
    throw new Error("WhatsApp ya está conectado.");
  }
  pairingPhone = normalizedPhone;
  const pairingPhoneDigits = pairingPhone.slice(1);

  // Si ya hay un socket vivo esperando código, pedir uno nuevo al mismo
  if (connectionStatus === "waiting_pairing_code" && sock && pairingRequested) {
    try {
      const fresh = await sock.requestPairingCode(
        pairingPhoneDigits,
      );
      if (fresh) {
        pairingCode = fresh;
        pairingDone = true;
        pairingFailure = null;
        console.info("[WhatsApp pairing] A fresh code was generated on the existing socket.", {
          requestId,
          codeLength: fresh.length,
          elapsedMs: Date.now() - startedAt,
        });
        if (io) io.emit("whatsapp_pairing_code", { pairingCode });
        return { code: fresh, pairingRequestId: requestId };
      }
    } catch (err) {
      console.warn("[WhatsApp pairing] Reusing the existing socket failed; starting a fresh session.", {
        requestId,
        errorName: err?.name,
        error: err?.message,
      });
    }
  }

  // Cerrar sesión anterior y empezar de cero en modo pairing
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  reconnectAttempts = 0;
  if (sock) {
    console.info("[WhatsApp pairing] Closing the previous socket before pairing.", {
      requestId,
      previousStatus: connectionStatus,
    });
    try {
      await sock.logout();
    } catch (error) {
      /* socket ya cerrado */
      console.warn("[WhatsApp pairing] Previous socket logout did not complete cleanly.", {
        requestId,
        errorName: error?.name,
        error: error?.message,
      });
    }
    sock = null;
  }
  // Limpiar credenciales para forzar sesión nueva
  try {
    const { clearAuth } = await useMySQLAuthState();
    await clearAuth();
    console.info("[WhatsApp pairing] Previous central credentials cleared.", {
      requestId,
    });
  } catch (err) {
    console.error("[WhatsApp pairing] Failed to clear previous credentials.", {
      requestId,
      errorName: err?.name,
      error: err?.message,
    });
    throw new Error("No se pudo preparar la sesión de WhatsApp. Intenta de nuevo.");
  }

  pairingMode = true;
  pairingRequested = false;
  pairingDone = false;
  pairingCode = null;
  qrCode = null;
  connectionStatus = "connecting";
  connecting = false;

  console.info("[WhatsApp pairing] Starting a fresh Baileys socket.", {
    requestId,
    phone: maskedPhone,
  });
  try {
    await initWhatsApp();
  } catch (error) {
    console.error("[WhatsApp pairing] Socket initialization failed.", {
      requestId,
      errorName: error?.name,
      error: error?.message,
    });
    pairingMode = false;
    pairingFailure = error;
    throw new Error("No se pudo iniciar WhatsApp para generar el código.");
  }

  // Baileys must first open the socket and emit a QR before it can request a pairing code.
  const deadline = Date.now() + 60000;
  console.info("[WhatsApp pairing] Waiting for the pairing response.", {
    requestId,
    timeoutMs: deadline - Date.now(),
  });
  while (!pairingCode && !pairingFailure && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (pairingFailure) {
    console.error("[WhatsApp pairing] Pairing flow failed before a code was returned.", {
      requestId,
      elapsedMs: Date.now() - startedAt,
      errorName: pairingFailure?.name,
      error: pairingFailure?.message,
      status: connectionStatus,
    });
    throw new Error(pairingFailure.message || "WhatsApp no pudo generar el código.");
  }
  if (!pairingCode) {
    console.error("[WhatsApp pairing] Timed out waiting for a pairing response.", {
      requestId,
      elapsedMs: Date.now() - startedAt,
      status: connectionStatus,
      socketAvailable: Boolean(sock),
      pairingRequested,
    });
    throw new Error("WhatsApp no respondió a tiempo. Intenta de nuevo.");
  }
  console.info("[WhatsApp pairing] Pairing code response returned to Admin.", {
    requestId,
    elapsedMs: Date.now() - startedAt,
  });
  return { code: pairingCode, pairingRequestId: requestId };
}

/**
 * Fuerza la reconexión de la sesión central (para regenerar QR).
 * @returns {Promise<object>} Estado resultante
 */
async function forceCentralConnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  reconnectAttempts = 0;
  pairingMode = false;
  pairingRequested = false;
  pairingDone = false;
  pairingCode = null;

  if (sock) {
    try {
      await sock.logout();
    } catch {
      /* ya cerrado */
    }
    sock = null;
  }
  try {
    const { clearAuth } = await useMySQLAuthState();
    await clearAuth();
  } catch (err) {
    console.error("Error limpiando auth en forceConnect:", err.message);
  }

  qrCode = null;
  connectionStatus = "connecting";
  connecting = false;

  await initWhatsApp();

  // Esperar a que aparezca el QR (máx 15s)
  const deadline = Date.now() + 15000;
  while (
    !qrCode &&
    Date.now() < deadline &&
    connectionStatus === "connecting"
  ) {
    await new Promise((r) => setTimeout(r, 250));
  }
  return { status: connectionStatus, qr: qrCode };
}

/**
 * Envía mensaje con reintento automático.
 * Solo reintenta ante un rechazo explícito; un timeout es ambiguo y no se
 * reintenta para evitar que el destinatario reciba el mismo mensaje dos veces.
 * @param {string} jid - JID del destinatario
 * @param {string} message - Texto del mensaje
 * @param {number} maxRetries - Máximo de reintentos
 * @returns {Promise<object>} resultado de sendMessage
 */
async function sendWithRetry(jid, message, maxRetries = 2) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const { result, status } = await sendAndWaitForMessageAck(
      sock,
      jid,
      message,
    );

    if (status >= 3) {
      return { result, finalStatus: status };
    }

    if (status !== 0) {
      throw new Error(
        status === 2
          ? "WhatsApp aceptó el mensaje, pero no confirmó su entrega al destinatario. No se reintentó para evitar duplicados."
          : status === 1
            ? "WhatsApp dejó el mensaje pendiente y no confirmó su recepción. No se reintentó para evitar duplicados."
            : "No se recibió confirmación de WhatsApp. El resultado es incierto y no se reintentó para evitar duplicados.",
      );
    }

    console.log(
      `⚠️ [WhatsApp] Intento ${attempt + 1} rechazado explícitamente (ERROR), reintentando...`,
    );
    await sleep(2000);
  }
  throw new Error("No se pudo entregar el mensaje tras varios intentos");
}

const MESSAGE_STATUS = {
  1: "pendiente (PENDING)",
  2: "aceptado por los servidores de WhatsApp (SERVER_ACK; entrega pendiente)",
  3: "entregado al dispositivo del destinatario (DELIVERY_ACK) ✅",
  4: "leído (READ)",
};

/**
 * Envía un mensaje de texto con protección anti-detección.
 * Usa cola de mensajes con delays aleatorios para simular comportamiento humano.
 * @param {string} phone - Número de teléfono del destinatario
 * @param {string} message - Texto del mensaje
 * @param {string} [senderPhone] - Número del remitente (para emitir estado)
 */
async function sendWhatsAppMessage(
  phone,
  message,
  senderPhone = null,
  isOTP = false,
) {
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
  pairingMode = false;
  pairingRequested = false;
  pairingDone = false;
  pairingCode = null;
  pairingPhone = null;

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
  setCurrentUserPhone,
  getPairingCode,
  requestCentralPairingCode,
  forceCentralConnect,
};
