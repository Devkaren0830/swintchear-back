import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_DIR = path.join(__dirname, "../../whatsapp-session");

let sock = null;
let qrCode = null;
let connectionStatus = "disconnected";

function getLogger() {
  return pino({ level: "silent" });
}

async function initWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: true,
    logger: getLogger(),
    browser: ["Switchear", "Chrome", "4.0.0"],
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

      if (shouldReconnect) {
        setTimeout(() => initWhatsApp(), 3000);
      }
    }

    if (connection === "open") {
      connectionStatus = "connected";
      qrCode = null;
      console.log("✅ WhatsApp conectado correctamente");
    }
  });

  return sock;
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

async function sendWhatsAppMessage(phone, message) {
  if (!sock || connectionStatus !== "connected") {
    throw new Error("WhatsApp no está conectado");
  }

  // Formatear número: quitar + y espacios, agregar @s.whatsapp.net
  const jid = phone.replace(/[^0-9]/g, "") + "@s.whatsapp.net";

  const result = await sock.sendMessage(jid, { text: message });
  return result;
}

async function logoutWhatsApp() {
  console.log("Cerrando sesión de WhatsApp...");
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

  if (fs.existsSync(SESSION_DIR)) {
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    console.log("Carpeta de sesión eliminada.");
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
