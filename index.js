import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import "dotenv/config";
import { createServer } from "http";
import { Server } from "socket.io";

import router from "./services/router/router.js";
import "./services/libs/db.js"; // conecta MySQL y crea tablas
import { verifyEmailConnection } from "./services/libs/email.js"; // verifica SMTP
import { registerSocketEvents } from "./services/socket/socketEvents.js";
import { initWhatsApp, getQR, getConnectionStatus, logoutWhatsApp } from "./services/libs/whatsapp.js";

dotenv.config();

const app = express();
const server = createServer(app);
const PORT = process.env.PORT || 4000;

// ── CORS ──────────────────────────────────────────────────────────
const ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "capacitor://localhost",
  "http://localhost",
  "http://192.168.1.80:4000", // Tu IP local actual
  "http://192.168.1.80",
  "https://swintchear-front.vercel.app",
];

if (process.env.FRONTEND_URL) {
  ORIGINS.push(process.env.FRONTEND_URL);
}

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || ORIGINS.includes(origin)) {
        callback(null, true);
        return;
      }

      callback(null, false);
    },
    credentials: true,
  }),
);
app.use(express.json());

// ── IP pública de salida (para autorizar en Brevo) ────────────────
app.get("/ip", async (req, res) => {
  try {
    const r = await fetch("https://api.ipify.org");
    const ip = await r.text();
    res.json({ ip });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Rutas HTTP ────────────────────────────────────────────────────
app.use("/api", router);

// ── Socket.io ────────────────────────────────────────────────────
const io = new Server(server, {
  cors: {
    origin: ORIGINS,
    credentials: true,
    methods: ["GET", "POST", "DELETE"],
  },
  maxHttpBufferSize: 1e8, // 100 MB limit for large base64 media uploads
});

registerSocketEvents(io);

// Verificar SMTP al arrancar (no bloquea ni detiene el servidor)
verifyEmailConnection();

// Inicializar conexión WhatsApp
initWhatsApp().catch((err) => console.error("❌ Error iniciando WhatsApp:", err));

// Endpoint para obtener el QR code si está disponible
app.get("/api/whatsapp-qr", async (req, res) => {
  const qr = getQR();
  const status = getConnectionStatus();

  if (!qr) {
    return res.status(200).json({
      connected: status === "connected",
      status,
      qr: null,
    });
  }

  try {
    const { toDataURL } = await import("qrcode");
    const qrSvg = await toDataURL(qr, { width: 300 });

    res.status(200).json({
      connected: false,
      status,
      qr: qrSvg,
    });
  } catch (err) {
    res.status(500).json({
      connected: false,
      status,
      error: "Error generando QR",
    });
  }
});

// Endpoint para cerrar sesión de WhatsApp
app.post("/api/whatsapp-logout", async (req, res) => {
  try {
    await logoutWhatsApp();
    res.status(200).json({ success: true, message: "Sesión de WhatsApp cerrada correctamente." });
  } catch (error) {
    console.error("Error en whatsapp-logout:", error);
    res.status(500).json({ success: false, error: "Error al cerrar sesión de WhatsApp." });
  }
});

// ── Arrancar servidor ─────────────────────────────────────────────
server.listen(PORT, "0.0.0.0", () => {
  console.log(`
┌────────────────────────────────────────────────────────┐
│ 🚀 Switchear Server is running                         │
│ ➜ Local:   http://localhost:${PORT}/                   │
│ ➜ Network: http://192.168.1.80:${PORT}/                │
│ ➜ Socket:  ws://192.168.1.80:${PORT}                   │
└────────────────────────────────────────────────────────┘
  `);
});

export { io };
