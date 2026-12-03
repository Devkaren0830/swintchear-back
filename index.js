import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import "dotenv/config";
import { createServer } from "http";
import { Server } from "socket.io";
import rateLimit from "express-rate-limit";

import router from "./services/router/router.js";
import { dbReady } from "./services/libs/db.js";
import { verifyEmailConnection } from "./services/libs/email.js"; // verifica SMTP
import { registerSocketEvents } from "./services/socket/socketEvents.js";
import { initWhatsApp, setSocketIO } from "./services/libs/whatsapp.js";
import { setUserWhatsAppSocketIO, restoreSavedUserSessions } from "./services/libs/userWhatsAppManager.js";

dotenv.config();

const app = express();
const server = createServer(app);
const PORT = process.env.PORT || 4000;

// Render forwards client IPs through one trusted reverse proxy.
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

// ── CORS ──────────────────────────────────────────────────────────
const ORIGINS = [
  // Vite during local development.
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:5174",
  "http://127.0.0.1:5174",
  "http://localhost:5175",
  "http://127.0.0.1:5175",
  "http://localhost:5176",
  "http://127.0.0.1:5176",
  // Capacitor Android uses capacitor://localhost or https://localhost
  // depending on the WebView/runtime version. Keep both explicit.
  "capacitor://localhost",
  "http://localhost",
  "https://localhost",
  // Capacitor iOS, kept for future mobile builds.
  "ionic://localhost",
  "https://swintchear-front.vercel.app",
  "https://swintchear-admin.vercel.app",
];
//peperoni

for (const frontendUrls of [
  process.env.FRONTEND_URL,
  process.env.ADMIN_FRONTEND_URL,
]) {
  if (frontendUrls) {
    ORIGINS.push(
      ...frontendUrls
        .split(",")
        .map((url) => url.trim())
        .filter(Boolean),
    );
  }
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

// ── Rate Limiting ──────────────────────────────────────────────────
// Rate limiter general: 300 requests por 15 minutos por IP
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  message: {
    success: false,
    message: "Demasiadas solicitudes. Intenta de nuevo más tarde.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use("/api", generalLimiter);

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
  pingTimeout: 60000, // 60s antes de marcar offline (tolerante a móvil)
  pingInterval: 25000, // Cada 25s ping/pong
});

// Registrar instancia de Socket.io en el módulo de WhatsApp para emitir estados
setSocketIO(io);
setUserWhatsAppSocketIO(io);

registerSocketEvents(io);

// ── Arrancar servidor después de preparar la base de datos ──────────
await dbReady;

// Verificar SMTP al arrancar (no bloquea ni detiene el servidor)
verifyEmailConnection();

// Inicializar conexión WhatsApp después de preparar la base de datos
initWhatsApp().catch((err) =>
  console.error("❌ Error iniciando WhatsApp:", err),
);

server.listen(PORT, "0.0.0.0", () => {
  // Reactivar sesiones de WhatsApp ya vinculadas, sin esperar a que el usuario abra la app.
  restoreSavedUserSessions().catch((err) =>
    console.error("❌ Error restaurando sesiones de WhatsApp:", err),
  );
  console.log(`
┌────────────────────────────────────────────────────────┐
│ 🚀 Switchear Server is running                         │
│ ➜ Local:   http://localhost:${PORT}/                   │
│ ➜ Socket:  ws://localhost:${PORT}                      │
└────────────────────────────────────────────────────────┘
  `);
});

export { io };
