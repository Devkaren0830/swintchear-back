import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import "dotenv/config";
import { createServer } from "http";
import { Server } from "socket.io";

import router from "./services/router/router.js";
import "./services/libs/db.js"; // conecta MySQL y crea tablas
import { registerSocketEvents } from "./services/socket/socketEvents.js";

dotenv.config();

const app = express();
const server = createServer(app);
const PORT = process.env.PORT || 4000;

// ── CORS ──────────────────────────────────────────────────────────
const ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];

app.use(cors({ origin: ORIGINS, credentials: true }));
app.use(express.json());

// ── Rutas HTTP ────────────────────────────────────────────────────
app.use("/api", router);

// ── Socket.io ────────────────────────────────────────────────────
const io = new Server(server, {
  cors: {
    origin: ORIGINS,
    credentials: true,
    methods: ["GET", "POST"],
  },
  maxHttpBufferSize: 1e8, // 100 MB limit for large base64 media uploads
});

registerSocketEvents(io);

// ── Arrancar servidor ─────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`
┌────────────────────────────────────────────────────────┐
│ 🚀 Switchear Server is running                         │
│ ➜ Local:  http://localhost:${PORT}/                      │
│ ➜ Socket: ws://localhost:${PORT}                         │
│ ➜ CORS:   habilitado para http://localhost:5173        │
└────────────────────────────────────────────────────────┘
  `);
});

export { io };
