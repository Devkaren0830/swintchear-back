import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import { useMySQLAuthState } from "./whatsappAuthState.js";

let sock = null;
let qrCode = null;
let connectionStatus = "disconnected";
let connecting = false;
let reconnectTimer = null;

function getLogger() {
  return pino({ level: "silent" });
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
      browser: ["Switchear", "Chrome", "4.0.0"],
      markOnlineOnConnect: false,
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        qrCode = qr;
        connectionStatus = "waiting_qr";
        console.log("\n📱 Escanea el QR code con tu WhatsApp:\n");
      }

      if (connection === "close") {
        const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        console.log(
          `❌ Conexión cerrada. Razón: ${DisconnectReason[statusCode] || statusCode}. Reconectando: ${shouldReconnect}`
        );

        connectionStatus = "disconnected";
        qrCode = null;
        sock = null;
        connecting = false;

        if (shouldReconnect) {
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => initWhatsApp(), 3000);
        }
      }

      if (connection === "open") {
        connectionStatus = "connected";
        qrCode = null;
        connecting = false;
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

const MESSAGE_STATUS = {
  1: "pendiente (PENDING)",
  2: "recibido por tu teléfono (SERVER_ACK) ✅",
  3: "entregado al destinatario (DELIVERY_ACK) ✅",
  4: "leído (READ)",
};

/**
 * Envía un mensaje de texto y rastrea su estado de entrega.
 * Devuelve { success, statusCode } donde statusCode 2+ significa que
 * el mensaje llegó al teléfono vinculado.
 */
async function sendWhatsAppMessage(phone, message) {
  if (!sock || connectionStatus !== "connected") {
    throw new Error("WhatsApp no está conectado");
  }

  // Formatear número: quitar + y espacios, agregar @s.whatsapp.net
  const jid = phone.replace(/[^0-9]/g, "") + "@s.whatsapp.net";

  const result = await sock.sendMessage(jid, { text: message });
  const keyId = result?.key?.id;

  if (keyId) {
    const handler = (updates) => {
      for (const update of updates) {
        if (update.key?.id === keyId) {
          const label =
            MESSAGE_STATUS[update.status] || `estado ${update.status}`;
          console.log(`📱 [WhatsApp] OTP a ${phone}: ${label}`);
          if (update.status >= 3) {
            sock?.ev?.off("messages.update", handler);
          }
        }
      }
    };
    sock.ev.on("messages.update", handler);
    setTimeout(() => sock?.ev?.off("messages.update", handler), 60000);
  }

  return result;
}

async function logoutWhatsApp() {
  console.log("Cerrando sesión de WhatsApp...");
  clearTimeout(reconnectTimer);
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

export {
  initWhatsApp,
  getSock,
  getQR,
  getConnectionStatus,
  sendWhatsAppMessage,
  logoutWhatsApp,
};