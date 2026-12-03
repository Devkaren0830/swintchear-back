import { Router } from "express";
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import bcrypt from "bcrypt";
import rateLimit from "express-rate-limit";
import pool from "../libs/db.js";
import WhatsAppService from "../controller/whatsappService.js";
import audioTranscriptionService from "../controller/audioTranscriptionService.js";
import {
  checkToken,
  generateAdminToken,
  checkAdminToken,
} from "../libs/jwt.js";
import { createAuthRateLimitHandler } from "../libs/authRateLimit.js";
import { normalizeWhatsAppPairingPhone } from "../libs/whatsappPairingPhone.js";
import {
  getQR,
  getConnectionStatus,
  logoutWhatsApp,
  getQueueStatus,
  getPairingCode,
  requestCentralPairingCode,
  forceCentralConnect,
} from "../libs/whatsapp.js";
import {
  ensureUserWhatsApp,
  getUserWhatsAppStatus,
  requestUserWhatsAppPairingCode,
  logoutUserWhatsApp,
  sendUserWhatsAppMessage,
  normalizePhoneNumber,
  PHONE_MISMATCH_CODE,
  USER_IDENTITY_MISMATCH_CODE,
} from "../libs/userWhatsAppManager.js";
import { markMessagesAsReadFromSwitchear } from "../libs/whatsappSync.js";
import {
  deletePushToken,
  deleteAdminPushToken,
  isFirebasePushConfigured,
  savePushToken,
  saveAdminPushToken,
  sendAdminSupportNotification,
} from "../libs/pushNotifications.js";

const router = Router();
const svc = new WhatsAppService();
const supportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Se recibieron muchas solicitudes. Intenta de nuevo más tarde.",
  },
});
const supportMessageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Se recibieron muchas solicitudes. Intenta de nuevo más tarde.",
  },
});

const hashSupportToken = (token) =>
  createHash("sha256").update(token).digest("hex");

const validateSupportMessage = (message) =>
  typeof message === "string" &&
  message.trim().length > 0 &&
  message.trim().length <= 2000;

function notifyAdminsOfSupportMessage(ticketId, userPhone) {
  void sendAdminSupportNotification({ ticketId, userPhone }).catch((error) => {
    console.error("No se pudo enviar el aviso push de soporte a Admin:", error);
  });
}

async function getPublicSupportTicket(ticketId, token) {
  if (
    !/^\d+$/.test(String(ticketId)) ||
    typeof token !== "string" ||
    token.length < 32
  ) {
    return null;
  }
  const [tickets] = await pool.execute(
    "SELECT id, user_phone, status, access_token_hash FROM SupportTickets WHERE id = ?",
    [ticketId],
  );
  if (!tickets.length) return null;
  const suppliedHash = Buffer.from(hashSupportToken(token), "hex");
  const storedHash = Buffer.from(tickets[0].access_token_hash, "hex");
  if (
    suppliedHash.length !== storedHash.length ||
    !timingSafeEqual(suppliedHash, storedHash)
  ) {
    return null;
  }
  return tickets[0];
}

// Admin JWTs are valid for administration routes but never identify a
// personal WhatsApp session. Keep userId and phone bound to the same JWT.
const checkPersonalUserToken = (req, res, next) => {
  if (
    req.user?.role === "admin" ||
    req.user?.id == null ||
    !normalizePhoneNumber(req.user?.phone)
  ) {
    return res.status(403).json({
      success: false,
      error: "Se requiere una sesión de usuario para gestionar WhatsApp.",
    });
  }
  next();
};

/**
 * Guarda el método de autenticación de WhatsApp elegido por el usuario.
 * Persiste en BD para que, al recargar o reiniciar, se regenere SIEMPRE
 * el mismo método (código o QR) y nunca se mezclen.
 * @param {string|number} userId - ID del usuario
 * @param {"code"|"qr"} mode - Método elegido
 */
async function saveWhatsAppAuthMode(userId, mode) {
  if (mode !== "code" && mode !== "qr") return;
  try {
    await pool.execute("UPDATE Users SET whatsapp_auth_mode = ? WHERE id = ?", [
      mode,
      userId,
    ]);
  } catch (err) {
    // La columna puede no existir todavía (migración pendiente)
    console.log(`ℹ️ No se pudo guardar whatsapp_auth_mode: ${err.message}`);
  }
}

// Rate limiter estricto para autenticación: 15 requests por 15 minutos por IP.
// send-otp y verify-otp usan instancias separadas para que un bloqueo en un
// canal no impida usar el otro (buckets independientes por ruta).
// Contabiliza solo lo que representa intención real del usuario:
//   - < 400  → petición correcta
//   - 429    → reintento sobre un límite ya alcanzado (no debe quedar libre)
//   - 4xx/5xx de fallo interno (400, 500, 503…) → no consume el cupo
const authLimiterWindowMs = 15 * 60 * 1000;
const authLimiterMessage = {
  success: false,
  message: "Demasiados intentos de autenticación. Intenta de nuevo más tarde.",
};

const authLimiterOptions = {
  windowMs: authLimiterWindowMs,
  max: 15,
  message: authLimiterMessage,
  standardHeaders: true,
  legacyHeaders: false,
  handler: createAuthRateLimitHandler(authLimiterWindowMs, authLimiterMessage),
  requestWasSuccessful: (req, res) =>
    res.statusCode < 400 || res.statusCode === 429,
};

const sendOtpLimiter = rateLimit({ ...authLimiterOptions });
const verifyOtpLimiter = rateLimit({ ...authLimiterOptions });
const appLockLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Demasiados intentos de desbloqueo. Intenta de nuevo más tarde.",
  },
});
const appLockStatusLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Demasiadas consultas de seguridad. Intenta de nuevo más tarde.",
  },
});

// ── Rutas públicas ──────────────────────────────────────────────
router.get("/", (req, res) => {
  res.json({ status: "ok", message: "Switchear API running 🚀" });
});

// Health check: verifica DB, WhatsApp y uptime
router.get("/health", async (req, res) => {
  const health = {
    status: "ok",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    services: {},
  };
  health.services.pushNotifications = {
    status: isFirebasePushConfigured() ? "configured" : "not_configured",
  };

  // Check MySQL
  try {
    const conn = await pool.getConnection();
    await conn.query("SELECT 1");
    conn.release();
    health.services.database = { status: "ok", type: "mysql" };
  } catch (err) {
    health.services.database = { status: "error", message: err.message };
    health.status = "degraded";
  }

  // Check WhatsApp
  const whatsappStatus = getConnectionStatus();
  health.services.whatsapp = {
    status: whatsappStatus === "connected" ? "ok" : "warning",
    connection: whatsappStatus,
  };

  const statusCode = health.status === "ok" ? 200 : 503;
  res.status(statusCode).json(health);
});

router.post("/support/tickets", supportLimiter, async (req, res) => {
  const { phone, message } = req.body;
  if (
    typeof phone !== "string" ||
    !/^\+[1-9]\d{6,14}$/.test(phone) ||
    !validateSupportMessage(message)
  ) {
    return res.status(400).json({
      success: false,
      message:
        "Ingresa un teléfono válido y un mensaje de hasta 2000 caracteres.",
    });
  }

  let connection;
  try {
    const [users] = await pool.execute(
      "SELECT account_status FROM Users WHERE phone = ?",
      [phone],
    );
    if (users.length === 0 || users[0].account_status !== "blocked") {
      return res.status(403).json({
        success: false,
        message:
          "El soporte desde este formulario está disponible para cuentas bloqueadas.",
      });
    }

    const accessToken = randomBytes(32).toString("hex");
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [ticketResult] = await connection.execute(
      "INSERT INTO SupportTickets (user_phone, access_token_hash) VALUES (?, ?)",
      [phone, hashSupportToken(accessToken)],
    );
    await connection.execute(
      "INSERT INTO SupportMessages (ticket_id, sender, body) VALUES (?, 'user', ?)",
      [ticketResult.insertId, message.trim()],
    );
    await connection.commit();
    notifyAdminsOfSupportMessage(ticketResult.insertId, phone);
    return res.status(201).json({
      success: true,
      ticketId: String(ticketResult.insertId),
      accessToken,
      status: "open",
    });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error(
          "No se pudo revertir la creación del ticket:",
          rollbackError,
        );
      }
    }
    console.error("No se pudo crear el ticket de soporte:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudo crear la solicitud de soporte.",
    });
  } finally {
    connection?.release();
  }
});

router.get(
  "/support/tickets/:id/messages",
  supportMessageLimiter,
  async (req, res) => {
    try {
      const ticket = await getPublicSupportTicket(
        req.params.id,
        req.headers["x-support-token"],
      );
      if (!ticket) {
        return res.status(404).json({
          success: false,
          message: "No se encontró la conversación de soporte.",
        });
      }
      const [messages] = await pool.execute(
        `SELECT id, sender, body, created_at
       FROM SupportMessages
       WHERE ticket_id = ?
       ORDER BY created_at ASC, id ASC`,
        [ticket.id],
      );
      await pool.execute(
        `UPDATE SupportTickets
       SET user_read_message_id = GREATEST(
         user_read_message_id,
         COALESCE((SELECT MAX(id) FROM SupportMessages WHERE ticket_id = ? AND sender = 'admin'), 0)
       )
       WHERE id = ?`,
        [ticket.id, ticket.id],
      );
      return res.json({
        success: true,
        status: ticket.status,
        messages,
        unreadCount: 0,
      });
    } catch (error) {
      console.error("No se pudo cargar la conversación de soporte:", error);
      return res.status(500).json({
        success: false,
        message: "No se pudo cargar la conversación de soporte.",
      });
    }
  },
);

router.post(
  "/support/tickets/:id/messages",
  supportMessageLimiter,
  async (req, res) => {
    const { message } = req.body;
    if (!validateSupportMessage(message)) {
      return res.status(400).json({
        success: false,
        message: "Escribe un mensaje de hasta 2000 caracteres.",
      });
    }
    try {
      const ticket = await getPublicSupportTicket(
        req.params.id,
        req.headers["x-support-token"],
      );
      if (!ticket) {
        return res.status(404).json({
          success: false,
          message: "No se encontró la conversación de soporte.",
        });
      }
      if (ticket.status === "closed") {
        return res.status(409).json({
          success: false,
          message: "Esta conversación fue cerrada por soporte.",
        });
      }
      await pool.execute(
        "INSERT INTO SupportMessages (ticket_id, sender, body) VALUES (?, 'user', ?)",
        [ticket.id, message.trim()],
      );
      await pool.execute(
        "UPDATE SupportTickets SET updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [ticket.id],
      );
      notifyAdminsOfSupportMessage(ticket.id, ticket.user_phone);
      return res.status(201).json({ success: true });
    } catch (error) {
      console.error("No se pudo enviar el mensaje a soporte:", error);
      return res.status(500).json({
        success: false,
        message: "No se pudo enviar el mensaje.",
      });
    }
  },
);

router.post("/admin/login", async (req, res) => {
  try {
    const { username, password } = req.body;
    const pool = (await import("../libs/db.js")).default;
    const conn = await pool.getConnection();
    const [rows] = await conn.query(
      "SELECT id, username, password FROM Admins WHERE username = ?",
      [username],
    );
    conn.release();
    if (rows.length === 0) {
      return res
        .status(401)
        .json({ success: false, error: "Credenciales inválidas" });
    }
    const admin = rows[0];
    const validPassword = await bcrypt.compare(password, admin.password);
    if (!validPassword) {
      return res
        .status(401)
        .json({ success: false, error: "Credenciales inválidas" });
    }
    const token = generateAdminToken({
      id: admin.id,
      username: admin.username,
    });
    res.json({ success: true, token });
  } catch (err) {
    res
      .status(500)
      .json({ success: false, error: "Error interno del servidor" });
  }
});

router.post("/admin/push-tokens", checkAdminToken, async (req, res) => {
  const { token, platform = "android" } = req.body || {};
  if (
    typeof token !== "string" ||
    token.length < 20 ||
    token.length > 4096 ||
    platform !== "android"
  ) {
    return res.status(400).json({
      success: false,
      message: "Token de notificaciones o plataforma no válidos.",
    });
  }

  try {
    await saveAdminPushToken({
      adminId: req.admin.id,
      token,
      platform,
    });
    return res.json({ success: true });
  } catch (error) {
    console.error("No se pudo registrar token push de Admin:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudo registrar este dispositivo Admin para notificaciones.",
    });
  }
});

router.delete("/admin/push-tokens", checkAdminToken, async (req, res) => {
  const { token } = req.body || {};
  if (typeof token !== "string" || token.length < 20 || token.length > 4096) {
    return res.status(400).json({
      success: false,
      message: "Token de notificaciones no válido.",
    });
  }

  try {
    await deleteAdminPushToken({ adminId: req.admin.id, token });
    return res.json({ success: true });
  } catch (error) {
    console.error("No se pudo retirar token push de Admin:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudo retirar este dispositivo Admin de las notificaciones.",
    });
  }
});

router.get("/admin/dashboard-summary", checkAdminToken, async (req, res) => {
  try {
    const [[users]] = await pool.execute(
      `SELECT COUNT(*) AS total,
              SUM(account_status = 'active') AS active,
              SUM(account_status = 'blocked') AS blocked
       FROM Users`,
    );
    const [[messages]] = await pool.execute(
      "SELECT COUNT(*) AS total FROM Messages",
    );
    const [[reports]] = await pool.execute(
      `SELECT COUNT(DISTINCT reported_user_id) AS accounts,
              COUNT(*) AS total
       FROM (
         SELECT reported_user_id FROM AdminUserReports
         UNION ALL
         SELECT reported_user_id FROM UserReports
       ) all_reports`,
    );
    return res.json({
      success: true,
      users: {
        total: Number(users.total || 0),
        active: Number(users.active || 0),
        blocked: Number(users.blocked || 0),
      },
      reports: {
        accounts: Number(reports.accounts || 0),
        total: Number(reports.total || 0),
      },
      messages: { total: Number(messages.total || 0) },
      server: { uptime: process.uptime() },
    });
  } catch (error) {
    console.error("No se pudo cargar el resumen administrativo:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudo cargar el resumen del sistema.",
    });
  }
});

router.get("/admin/users", checkAdminToken, async (req, res) => {
  try {
    const [users] = await pool.execute(
      `SELECT u.id, u.phone, u.name, u.account_status, u.block_reason,
              u.created_at, u.last_seen,
             COUNT(DISTINCT admin_reports.id) + COUNT(DISTINCT user_reports.id) AS report_count,
             (SELECT latest_report.reason
              FROM (
                SELECT reported_user_id,
                       CONVERT(reason USING utf8mb4) COLLATE utf8mb4_unicode_ci AS reason,
                       created_at
                FROM AdminUserReports
                UNION ALL
                SELECT reported_user_id,
                       CONVERT(reason USING utf8mb4) COLLATE utf8mb4_unicode_ci AS reason,
                       created_at
                FROM UserReports
              ) latest_report
              WHERE latest_report.reported_user_id = u.id
              ORDER BY latest_report.created_at DESC
              LIMIT 1) AS latest_report_reason
       FROM Users u
       LEFT JOIN AdminUserReports admin_reports ON admin_reports.reported_user_id = u.id
       LEFT JOIN UserReports user_reports ON user_reports.reported_user_id = u.id
       GROUP BY u.id, u.phone, u.name, u.account_status, u.block_reason,
                u.created_at, u.last_seen
       ORDER BY u.created_at DESC`,
    );
    return res.json({ success: true, users });
  } catch (error) {
    console.error("No se pudo cargar la lista de usuarios:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudo cargar la lista de usuarios.",
    });
  }
});

router.patch("/admin/users/:id/status", checkAdminToken, async (req, res) => {
  const userId = Number(req.params.id);
  const { status } = req.body;
  const reason =
    typeof req.body.reason === "string" ? req.body.reason.trim() : "";
  if (!Number.isSafeInteger(userId) || userId < 1) {
    return res.status(400).json({ success: false, message: "ID inválido." });
  }
  if (!["active", "blocked"].includes(status)) {
    return res.status(400).json({
      success: false,
      message: "El estado debe ser activo o bloqueado.",
    });
  }
  if (status === "blocked" && (reason.length < 3 || reason.length > 500)) {
    return res.status(400).json({
      success: false,
      message: "Indica el motivo del bloqueo (3 a 500 caracteres).",
    });
  }

  try {
    const [result] = await pool.execute(
      `UPDATE Users
       SET account_status = ?,
           block_reason = CASE WHEN ? = 'blocked' THEN ? ELSE NULL END
       WHERE id = ?`,
      [status, status, status === "blocked" ? reason : null, userId],
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: "No se encontró el usuario.",
      });
    }
    return res.json({ success: true, status });
  } catch (error) {
    console.error("No se pudo actualizar el estado del usuario:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudo actualizar el estado del usuario.",
    });
  }
});

router.post("/admin/users/:id/reports", checkAdminToken, async (req, res) => {
  const userId = Number(req.params.id);
  const reason =
    typeof req.body.reason === "string" ? req.body.reason.trim() : "";
  if (!Number.isSafeInteger(userId) || userId < 1) {
    return res.status(400).json({ success: false, message: "ID inválido." });
  }
  if (reason.length < 3 || reason.length > 500) {
    return res.status(400).json({
      success: false,
      message: "Indica el motivo del reporte (3 a 500 caracteres).",
    });
  }

  try {
    const [users] = await pool.execute("SELECT id FROM Users WHERE id = ?", [
      userId,
    ]);
    if (users.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No se encontró el usuario.",
      });
    }
    await pool.execute(
      `INSERT INTO AdminUserReports (reported_user_id, reported_by_admin_id, reason)
       VALUES (?, ?, ?)`,
      [userId, req.admin.id, reason],
    );
    return res.status(201).json({ success: true });
  } catch (error) {
    console.error("No se pudo registrar el reporte administrativo:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudo registrar el reporte.",
    });
  }
});

router.put("/admin/password", checkAdminToken, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (
    typeof currentPassword !== "string" ||
    typeof newPassword !== "string" ||
    newPassword.length < 10 ||
    Buffer.byteLength(newPassword, "utf8") > 72
  ) {
    return res.status(400).json({
      success: false,
      message: "La nueva contraseña debe tener entre 10 y 72 bytes.",
    });
  }

  try {
    const [admins] = await pool.execute(
      "SELECT password FROM Admins WHERE id = ? AND username = ?",
      [req.admin.id, req.admin.username],
    );
    if (
      admins.length === 0 ||
      !(await bcrypt.compare(currentPassword, admins[0].password))
    ) {
      return res.status(401).json({
        success: false,
        message: "La contraseña actual no es correcta.",
      });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await pool.execute("UPDATE Admins SET password = ? WHERE id = ?", [
      passwordHash,
      req.admin.id,
    ]);
    return res.json({ success: true });
  } catch (error) {
    console.error("No se pudo cambiar la contraseña administrativa:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudo cambiar la contraseña.",
    });
  }
});

router.put("/admin/username", checkAdminToken, async (req, res) => {
  const { currentPassword, newUsername } = req.body;
  const username = typeof newUsername === "string" ? newUsername.trim() : "";
  if (
    typeof currentPassword !== "string" ||
    username.length === 0 ||
    username.length > 50
  ) {
    return res.status(400).json({
      success: false,
      message: "El usuario debe tener entre 1 y 50 caracteres.",
    });
  }

  try {
    const [admins] = await pool.execute(
      "SELECT username, password FROM Admins WHERE id = ? AND username = ?",
      [req.admin.id, req.admin.username],
    );
    if (
      admins.length === 0 ||
      !(await bcrypt.compare(currentPassword, admins[0].password))
    ) {
      return res.status(401).json({
        success: false,
        message: "La contraseña actual no es correcta.",
      });
    }

    await pool.execute("UPDATE Admins SET username = ? WHERE id = ?", [
      username,
      req.admin.id,
    ]);
    return res.json({
      success: true,
      username,
      token: generateAdminToken({ id: req.admin.id, username }),
    });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        message: "Ese nombre de usuario ya está en uso.",
      });
    }
    console.error("No se pudo cambiar el usuario administrativo:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudo cambiar el usuario.",
    });
  }
});

router.get("/admin/support/tickets", checkAdminToken, async (req, res) => {
  try {
    const [tickets] = await pool.execute(
      `SELECT t.id, t.user_phone, t.status, t.created_at, t.updated_at,
         (SELECT body FROM SupportMessages WHERE ticket_id = t.id ORDER BY id DESC LIMIT 1) AS last_message,
         (SELECT sender FROM SupportMessages WHERE ticket_id = t.id ORDER BY id DESC LIMIT 1) AS last_sender,
         (SELECT COUNT(*) FROM SupportMessages
          WHERE ticket_id = t.id AND sender = 'user' AND id > t.admin_read_message_id) AS unread_count
       FROM SupportTickets t
       ORDER BY (t.status = 'open') DESC, t.updated_at DESC
       LIMIT 100`,
    );
    return res.json({ success: true, tickets });
  } catch (error) {
    console.error("No se pudieron cargar los tickets de soporte:", error);
    return res.status(500).json({
      success: false,
      message: "No se pudieron cargar las conversaciones de soporte.",
    });
  }
});

router.get(
  "/admin/support/tickets/:id/messages",
  checkAdminToken,
  async (req, res) => {
    const ticketId = Number(req.params.id);
    if (!Number.isSafeInteger(ticketId) || ticketId < 1) {
      return res.status(400).json({ success: false, message: "ID inválido." });
    }
    try {
      const [tickets] = await pool.execute(
        "SELECT id, user_phone, status FROM SupportTickets WHERE id = ?",
        [ticketId],
      );
      if (!tickets.length) {
        return res.status(404).json({
          success: false,
          message: "No se encontró la conversación.",
        });
      }
      const [messages] = await pool.execute(
        `SELECT id, sender, body, created_at
       FROM SupportMessages
       WHERE ticket_id = ?
       ORDER BY created_at ASC, id ASC`,
        [ticketId],
      );
      await pool.execute(
        `UPDATE SupportTickets
       SET admin_read_message_id = GREATEST(
         admin_read_message_id,
         COALESCE((SELECT MAX(id) FROM SupportMessages WHERE ticket_id = ? AND sender = 'user'), 0)
       )
       WHERE id = ?`,
        [ticketId, ticketId],
      );
      return res.json({
        success: true,
        ticket: tickets[0],
        messages,
      });
    } catch (error) {
      console.error("No se pudo abrir el ticket de soporte:", error);
      return res.status(500).json({
        success: false,
        message: "No se pudo abrir la conversación.",
      });
    }
  },
);

router.post(
  "/admin/support/tickets/:id/messages",
  checkAdminToken,
  async (req, res) => {
    const ticketId = Number(req.params.id);
    const { message } = req.body;
    if (!Number.isSafeInteger(ticketId) || ticketId < 1) {
      return res.status(400).json({ success: false, message: "ID inválido." });
    }
    if (!validateSupportMessage(message)) {
      return res.status(400).json({
        success: false,
        message: "Escribe un mensaje de hasta 2000 caracteres.",
      });
    }
    try {
      const [tickets] = await pool.execute(
        "SELECT status FROM SupportTickets WHERE id = ?",
        [ticketId],
      );
      if (!tickets.length) {
        return res.status(404).json({
          success: false,
          message: "No se encontró la conversación.",
        });
      }
      if (tickets[0].status === "closed") {
        return res.status(409).json({
          success: false,
          message: "Reabre la conversación para responder.",
        });
      }
      await pool.execute(
        "INSERT INTO SupportMessages (ticket_id, sender, body) VALUES (?, 'admin', ?)",
        [ticketId, message.trim()],
      );
      await pool.execute(
        "UPDATE SupportTickets SET updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [ticketId],
      );
      return res.status(201).json({ success: true });
    } catch (error) {
      console.error("No se pudo responder al ticket de soporte:", error);
      return res.status(500).json({
        success: false,
        message: "No se pudo enviar la respuesta.",
      });
    }
  },
);

router.patch(
  "/admin/support/tickets/:id/status",
  checkAdminToken,
  async (req, res) => {
    const ticketId = Number(req.params.id);
    const { status } = req.body;
    if (!Number.isSafeInteger(ticketId) || ticketId < 1) {
      return res.status(400).json({ success: false, message: "ID inválido." });
    }
    if (!["open", "closed"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "El estado debe ser abierto o cerrado.",
      });
    }
    try {
      const [result] = await pool.execute(
        "UPDATE SupportTickets SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        [status, ticketId],
      );
      if (!result.affectedRows) {
        return res.status(404).json({
          success: false,
          message: "No se encontró la conversación.",
        });
      }
      return res.json({ success: true, status });
    } catch (error) {
      console.error("No se pudo actualizar el ticket de soporte:", error);
      return res.status(500).json({
        success: false,
        message: "No se pudo actualizar el estado de la conversación.",
      });
    }
  },
);

// Envía el OTP al número
router.post("/send-otp", sendOtpLimiter, (req, res) => svc.sendOTP(req, res));

// Verifica el OTP y devuelve el JWT
router.post("/verify-otp", verifyOtpLimiter, (req, res) =>
  svc.verifyOTP(req, res),
);

// Transcripción de audio (Preprocesamiento ffmpeg + Whisper word-timestamps + LLM refinement)
router.post("/transcribe", checkToken, async (req, res) => {
  try {
    const { audioUrl } = req.body;
    if (!audioUrl) {
      return res
        .status(400)
        .json({ success: false, error: "audioUrl es requerido" });
    }
    const result = await audioTranscriptionService.transcribeAudio(audioUrl);
    return res.json(result);
  } catch (err) {
    console.error("Error en endpoint /api/transcribe:", err);
    // Devolvemos el mensaje real: son errores de validación/cola/tiempo máximo
    // pensados para el usuario (sin ellos el frontend solo ve un 500 genérico).
    return res.status(500).json({
      success: false,
      error: err?.message || "Error al procesar la transcripción",
    });
  }
});

// ── Rutas protegidas (requieren JWT válido) ─────────────────────
// Valida el token y devuelve los datos del usuario actual
router.get("/me", checkToken, async (req, res) => {
  try {
    const users = await svc._db.select("Users", { phone: req.user.phone });
    if (users.length > 0) {
      const dbUser = users[0];
      req.user.profile_pic = dbUser.profile_pic;
      req.user.name = dbUser.name;
    }
    res.json({ success: true, user: req.user });
  } catch (error) {
    res.json({ success: true, user: req.user });
  }
});

router.get("/app-lock/status", checkToken, async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT u.phone, (s.user_id IS NOT NULL) AS enabled
       FROM Users u
       LEFT JOIN UserAppSecurity s ON s.user_id = u.id
       WHERE u.id = ?`,
      [req.user.id],
    );
    if (rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, error: "Usuario no encontrado." });
    }
    return res.json({
      success: true,
      phone: rows[0].phone,
      enabled: Boolean(rows[0].enabled),
    });
  } catch (error) {
    console.error("No se pudo consultar el bloqueo local:", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo consultar la configuración de seguridad.",
    });
  }
});

router.get(
  "/app-lock/status/:phone",
  appLockStatusLimiter,
  async (req, res) => {
    try {
      const [rows] = await pool.execute(
        `SELECT (s.user_id IS NOT NULL) AS enabled
       FROM Users u
       LEFT JOIN UserAppSecurity s ON s.user_id = u.id
       WHERE u.phone = ?`,
        [req.params.phone],
      );
      return res.json({
        success: true,
        enabled: rows.length > 0 && Boolean(rows[0].enabled),
      });
    } catch (error) {
      console.error("No se pudo consultar el bloqueo local:", error);
      return res.status(500).json({
        success: false,
        error: "No se pudo consultar la configuración de seguridad.",
      });
    }
  },
);

router.post("/app-lock/unlock", appLockLimiter, async (req, res) => {
  try {
    const { phone, password } = req.body;
    if (typeof phone !== "string" || typeof password !== "string") {
      return res.status(400).json({
        success: false,
        error: "Ingresa la contraseña para desbloquear.",
      });
    }

    const [rows] = await pool.execute(
      `SELECT s.password_hash
       FROM Users u
       INNER JOIN UserAppSecurity s ON s.user_id = u.id
       WHERE u.phone = ?`,
      [phone],
    );
    if (
      rows.length === 0 ||
      !(await bcrypt.compare(password, rows[0].password_hash))
    ) {
      return res.status(401).json({
        success: false,
        error: "La contraseña no es correcta.",
      });
    }
    return res.json({ success: true });
  } catch (error) {
    console.error("No se pudo validar la contraseña local:", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo comprobar la contraseña.",
    });
  }
});

router.put("/app-lock", checkToken, async (req, res) => {
  try {
    const { password, currentPassword } = req.body;
    if (
      typeof password !== "string" ||
      password.length < 4 ||
      Buffer.byteLength(password, "utf8") > 72
    ) {
      return res.status(400).json({
        success: false,
        error:
          "La contraseña debe tener al menos 4 caracteres y no superar 72 bytes.",
      });
    }

    const [existing] = await pool.execute(
      "SELECT password_hash FROM UserAppSecurity WHERE user_id = ?",
      [req.user.id],
    );
    if (existing.length > 0) {
      if (
        typeof currentPassword !== "string" ||
        !(await bcrypt.compare(currentPassword, existing[0].password_hash))
      ) {
        return res.status(403).json({
          success: false,
          error: "La contraseña actual no es correcta.",
        });
      }
    } else if (
      typeof currentPassword === "string" &&
      currentPassword.length > 0
    ) {
      return res.status(403).json({
        success: false,
        error: "No existe una contraseña de bloqueo para esta cuenta.",
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    await pool.execute(
      `INSERT INTO UserAppSecurity (user_id, password_hash)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
      [req.user.id, passwordHash],
    );
    return res.json({ success: true });
  } catch (error) {
    console.error("No se pudo guardar la contraseña local:", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo guardar la contraseña de seguridad.",
    });
  }
});

router.delete("/app-lock", checkToken, async (req, res) => {
  try {
    const { currentPassword } = req.body;
    const [rows] = await pool.execute(
      "SELECT password_hash FROM UserAppSecurity WHERE user_id = ?",
      [req.user.id],
    );
    if (
      rows.length === 0 ||
      typeof currentPassword !== "string" ||
      !(await bcrypt.compare(currentPassword, rows[0].password_hash))
    ) {
      return res.status(403).json({
        success: false,
        error: "La contraseña actual no es correcta.",
      });
    }
    await pool.execute("DELETE FROM UserAppSecurity WHERE user_id = ?", [
      req.user.id,
    ]);
    return res.json({ success: true });
  } catch (error) {
    console.error("No se pudo desactivar la contraseña local:", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo desactivar la protección.",
    });
  }
});

router.post("/profile/picture", checkToken, (req, res) =>
  svc.updateProfilePicture(req, res),
);

router.get("/contacts", checkToken, (req, res) => svc.getContacts(req, res));
router.post("/contacts/check", checkToken, (req, res) =>
  svc.checkContact(req, res),
);
router.post("/contacts", checkToken, (req, res) => svc.saveContact(req, res));
router.delete("/contacts", checkToken, (req, res) =>
  svc.deleteContact(req, res),
);
router.patch("/contacts/:phone/block", checkToken, (req, res) =>
  svc.updateContactBlock(req, res),
);
router.delete("/contacts/:phone/block", checkToken, (req, res) =>
  svc.removeContactBlock(req, res),
);
router.post("/contacts/:phone/reports", checkToken, (req, res) =>
  svc.reportContact(req, res),
);

// Respuestas rápidas
router.get("/quick-replies", checkToken, (req, res) =>
  svc.getQuickReplies(req, res),
);
router.post("/quick-replies", checkToken, (req, res) =>
  svc.saveQuickReply(req, res),
);
router.delete("/quick-replies/:id", checkToken, (req, res) =>
  svc.deleteQuickReply(req, res),
);

router.get("/notification-settings", checkToken, (req, res) =>
  svc.getNotificationSettings(req, res),
);
router.post("/notification-settings", checkToken, (req, res) =>
  svc.saveNotificationSettings(req, res),
);

router.post(
  "/me/push-tokens",
  checkToken,
  checkPersonalUserToken,
  async (req, res) => {
    const {
      token,
      platform = "android",
      notificationStyleVersion = 1,
    } = req.body || {};
    if (
      typeof token !== "string" ||
      token.length < 20 ||
      token.length > 4096 ||
      !["android", "ios"].includes(platform) ||
      ![1, 2].includes(notificationStyleVersion) ||
      (notificationStyleVersion === 2 && platform !== "android")
    ) {
      return res.status(400).json({
        success: false,
        message: "Token de notificaciones o plataforma no válidos.",
      });
    }

    try {
      await savePushToken({
        userId: req.user.id,
        token,
        platform,
        notificationStyleVersion,
      });
      return res.json({ success: true });
    } catch (error) {
      console.error("No se pudo registrar token de notificaciones:", error);
      return res.status(500).json({
        success: false,
        message: "No se pudo registrar este dispositivo para notificaciones.",
      });
    }
  },
);

router.delete(
  "/me/push-tokens",
  checkToken,
  checkPersonalUserToken,
  async (req, res) => {
    const { token } = req.body || {};
    if (typeof token !== "string" || token.length < 20 || token.length > 4096) {
      return res.status(400).json({
        success: false,
        message: "Token de notificaciones no válido.",
      });
    }

    try {
      await deletePushToken({ userId: req.user.id, token });
      return res.json({ success: true });
    } catch (error) {
      console.error("No se pudo retirar token de notificaciones:", error);
      return res.status(500).json({
        success: false,
        message: "No se pudo retirar este dispositivo de las notificaciones.",
      });
    }
  },
);

// Búsqueda en mensajes
router.get("/search", checkToken, async (req, res) => {
  try {
    const { q, contact } = req.query;
    const currentUserPhone = req.user.phone;

    if (!q || q.trim().length < 2) {
      return res.status(400).json({
        success: false,
        message: "El término de búsqueda debe tener al menos 2 caracteres.",
      });
    }

    const searchTerm = `%${q.trim()}%`;
    let query;
    let params;

    if (contact) {
      // Buscar en una conversación específica
      query = `SELECT * FROM Messages
               WHERE text LIKE ?
                 AND ((sender_phone = ? AND receiver_phone = ?) OR (sender_phone = ? AND receiver_phone = ?))
               ORDER BY created_at DESC
               LIMIT 50`;
      params = [
        searchTerm,
        currentUserPhone,
        contact,
        contact,
        currentUserPhone,
      ];
    } else {
      // Buscar en todas las conversaciones
      query = `SELECT * FROM Messages
               WHERE text LIKE ?
                 AND (sender_phone = ? OR receiver_phone = ?)
               ORDER BY created_at DESC
               LIMIT 50`;
      params = [searchTerm, currentUserPhone, currentUserPhone];
    }

    const [rows] = await pool.execute(query, params);

    const results = rows.map((row) => ({
      id: row.id,
      senderPhone: row.sender_phone,
      receiverPhone: row.receiver_phone,
      text: row.text,
      type: row.type,
      createdAt: new Date(row.created_at).toISOString(),
      from: row.sender_phone === currentUserPhone ? "me" : "them",
    }));

    return res
      .status(200)
      .json({ success: true, results, count: results.length });
  } catch (error) {
    console.error("search error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al buscar mensajes." });
  }
});

// Actualizar nombre de perfil
router.put("/profile", checkToken, async (req, res) => {
  try {
    const { name } = req.body;
    const currentUserPhone = req.user.phone;

    if (!name || !name.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "El nombre es requerido." });
    }

    const sanitizedName = name.trim().substring(0, 255);
    await pool.execute("UPDATE Users SET name = ? WHERE phone = ?", [
      sanitizedName,
      currentUserPhone,
    ]);

    return res.status(200).json({ success: true, name: sanitizedName });
  } catch (error) {
    console.error("updateProfile error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al actualizar el perfil." });
  }
});

// ── Rutas de grupos ─────────────────────────────────────────────

// Crear grupo
router.post("/groups", checkToken, async (req, res) => {
  try {
    const { name, description, avatar, workspace } = req.body;
    const createdBy = req.user.phone;

    if (!name || !name.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "El nombre del grupo es requerido." });
    }

    const sanitizedName = name.trim().substring(0, 255);
    const sanitizedDesc = description
      ? description.trim().substring(0, 500)
      : null;
    const validWorkspaces = ["personal", "work", "family"];
    const groupWorkspace = validWorkspaces.includes(workspace)
      ? workspace
      : "personal";

    const [result] = await pool.execute(
      "INSERT INTO `Groups` (name, description, avatar, workspace, created_by) VALUES (?, ?, ?, ?, ?)",
      [sanitizedName, sanitizedDesc, avatar || null, groupWorkspace, createdBy],
    );

    const groupId = result.insertId;

    // Agregar al creador como admin
    await pool.execute(
      "INSERT INTO GroupMembers (group_id, user_phone, role, can_add_members) VALUES (?, ?, 'admin', 1)",
      [groupId, createdBy],
    );

    return res.status(201).json({
      success: true,
      group: {
        id: groupId,
        name: sanitizedName,
        description: sanitizedDesc,
        avatar: avatar || null,
        workspace: groupWorkspace,
        createdBy,
      },
    });
  } catch (error) {
    console.error("createGroup error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al crear el grupo." });
  }
});

// Listar grupos del usuario
router.get("/groups", checkToken, async (req, res) => {
  try {
    const userPhone = req.user.phone;

    const [groups] = await pool.execute(
      `SELECT g.*, gm.role, gm.can_add_members,
              (SELECT COUNT(*) FROM GroupMembers WHERE group_id = g.id) as member_count,
              last_msg.text AS last_message,
              last_msg.type AS last_message_type,
              last_msg.created_at AS last_message_time,
              last_msg.sender_phone AS last_message_sender
       FROM \`Groups\` g
       INNER JOIN GroupMembers gm ON g.id = gm.group_id
       LEFT JOIN (
         SELECT group_id, MAX(id) as max_id
         FROM GroupMessages
         GROUP BY group_id
       ) last_msg_ids ON g.id = last_msg_ids.group_id
       LEFT JOIN GroupMessages last_msg ON last_msg_ids.max_id = last_msg.id
       WHERE gm.user_phone = ?
       ORDER BY COALESCE(last_msg.created_at, g.created_at) DESC`,
      [userPhone],
    );

    const result = groups.map((g) => ({
      ...g,
      last_message:
        g.last_message_type === "audio"
          ? "🎤 Mensaje de voz"
          : g.last_message_type === "image"
            ? "🖼️ Foto"
            : g.last_message_type === "video"
              ? "🎬 Video"
              : g.last_message,
    }));

    return res.status(200).json({ success: true, groups: result });
  } catch (error) {
    console.error("getGroups error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al obtener grupos." });
  }
});

// Obtener detalle de grupo (con miembros)
router.get("/groups/:id", checkToken, async (req, res) => {
  try {
    const { id } = req.params;
    const userPhone = req.user.phone;

    // Verificar que el usuario es miembro
    const [membership] = await pool.execute(
      "SELECT * FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
      [id, userPhone],
    );

    if (membership.length === 0) {
      return res
        .status(403)
        .json({ success: false, message: "No eres miembro de este grupo." });
    }

    const [groups] = await pool.execute("SELECT * FROM `Groups` WHERE id = ?", [
      id,
    ]);
    if (groups.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Grupo no encontrado." });
    }

    const [members] = await pool.execute(
      `SELECT gm.user_phone, gm.role, gm.can_add_members, gm.joined_at,
              u.name, u.profile_pic, u.last_seen
       FROM GroupMembers gm
       LEFT JOIN Users u ON gm.user_phone = u.phone
       WHERE gm.group_id = ?`,
      [id],
    );

    return res.status(200).json({
      success: true,
      group: groups[0],
      members,
      myRole: membership[0].role,
      myCanAddMembers: membership[0].can_add_members === 1,
    });
  } catch (error) {
    console.error("getGroup error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al obtener el grupo." });
  }
});

// Editar grupo (solo admin)
router.put("/groups/:id", checkToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, avatar, workspace } = req.body;
    const userPhone = req.user.phone;

    // Verificar que es admin
    const [membership] = await pool.execute(
      "SELECT role FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
      [id, userPhone],
    );

    if (membership.length === 0 || membership[0].role !== "admin") {
      return res.status(403).json({
        success: false,
        message: "No tienes permisos para editar este grupo.",
      });
    }

    const updates = [];
    const params = [];

    if (name && name.trim()) {
      updates.push("name = ?");
      params.push(name.trim().substring(0, 255));
    }
    if (description !== undefined) {
      updates.push("description = ?");
      params.push(description ? description.trim().substring(0, 500) : null);
    }
    if (avatar !== undefined) {
      updates.push("avatar = ?");
      params.push(avatar);
    }
    if (workspace !== undefined) {
      const validWorkspaces = ["personal", "work", "family"];
      updates.push("workspace = ?");
      params.push(validWorkspaces.includes(workspace) ? workspace : "personal");
    }

    if (updates.length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "No hay campos para actualizar." });
    }

    params.push(id);
    await pool.execute(
      `UPDATE \`Groups\` SET ${updates.join(", ")} WHERE id = ?`,
      params,
    );

    return res
      .status(200)
      .json({ success: true, message: "Grupo actualizado." });
  } catch (error) {
    console.error("updateGroup error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al actualizar el grupo." });
  }
});

// Eliminar grupo (solo creador)
router.delete("/groups/:id", checkToken, async (req, res) => {
  try {
    const { id } = req.params;
    const userPhone = req.user.phone;

    const [groups] = await pool.execute(
      "SELECT created_by FROM `Groups` WHERE id = ?",
      [id],
    );
    if (groups.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Grupo no encontrado." });
    }

    if (groups[0].created_by !== userPhone) {
      return res.status(403).json({
        success: false,
        message: "Solo el creador puede eliminar el grupo.",
      });
    }

    await pool.execute("DELETE FROM `Groups` WHERE id = ?", [id]);

    return res.status(200).json({ success: true, message: "Grupo eliminado." });
  } catch (error) {
    console.error("deleteGroup error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al eliminar el grupo." });
  }
});

// Agregar miembro al grupo
router.post("/groups/:id/members", checkToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { phone } = req.body;
    const userPhone = req.user.phone;

    if (!phone) {
      return res.status(400).json({
        success: false,
        message: "El número de teléfono es requerido.",
      });
    }

    // Verificar que el solicitante es admin o tiene permiso
    const [membership] = await pool.execute(
      "SELECT role, can_add_members FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
      [id, userPhone],
    );

    if (membership.length === 0) {
      return res
        .status(403)
        .json({ success: false, message: "No eres miembro de este grupo." });
    }

    const isAdmin = membership[0].role === "admin";
    const canAdd = membership[0].can_add_members === 1;

    if (!isAdmin && !canAdd) {
      return res.status(403).json({
        success: false,
        message: "No tienes permisos para agregar miembros.",
      });
    }

    // Verificar que el usuario a agregar existe
    const [users] = await pool.execute(
      "SELECT phone FROM Users WHERE phone = ?",
      [phone],
    );
    if (users.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "El usuario no existe." });
    }

    // Verificar que no sea ya miembro
    const [existing] = await pool.execute(
      "SELECT id FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
      [id, phone],
    );

    if (existing.length > 0) {
      return res.status(409).json({
        success: false,
        message: "El usuario ya es miembro del grupo.",
      });
    }

    await pool.execute(
      "INSERT INTO GroupMembers (group_id, user_phone, role, can_add_members) VALUES (?, ?, 'member', 0)",
      [id, phone],
    );

    return res
      .status(201)
      .json({ success: true, message: "Miembro agregado." });
  } catch (error) {
    console.error("addMember error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al agregar miembro." });
  }
});

// Eliminar miembro del grupo
router.delete("/groups/:id/members/:phone", checkToken, async (req, res) => {
  try {
    const { id, phone } = req.params;
    const userPhone = req.user.phone;

    // Verificar que el solicitante es admin o tiene permiso
    const [membership] = await pool.execute(
      "SELECT role, can_add_members FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
      [id, userPhone],
    );

    if (membership.length === 0) {
      return res
        .status(403)
        .json({ success: false, message: "No eres miembro de este grupo." });
    }

    const isAdmin = membership[0].role === "admin";
    const canAdd = membership[0].can_add_members === 1;

    if (!isAdmin && !canAdd) {
      return res.status(403).json({
        success: false,
        message: "No tienes permisos para eliminar miembros.",
      });
    }

    // No permitir eliminarse a sí mismo (usar leave en su lugar)
    if (phone === userPhone) {
      return res
        .status(400)
        .json({ success: false, message: "Use la ruta de salir del grupo." });
    }

    // Verificar que el miembro a eliminar existe
    const [target] = await pool.execute(
      "SELECT id FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
      [id, phone],
    );

    if (target.length === 0) {
      return res.status(404).json({
        success: false,
        message: "El usuario no es miembro del grupo.",
      });
    }

    await pool.execute(
      "DELETE FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
      [id, phone],
    );

    return res
      .status(200)
      .json({ success: true, message: "Miembro eliminado." });
  } catch (error) {
    console.error("removeMember error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al eliminar miembro." });
  }
});

// Salir del grupo
router.post("/groups/:id/leave", checkToken, async (req, res) => {
  try {
    const { id } = req.params;
    const userPhone = req.user.phone;

    // Verificar que es miembro
    const [membership] = await pool.execute(
      "SELECT role FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
      [id, userPhone],
    );

    if (membership.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "No eres miembro de este grupo." });
    }

    // Si es el único admin, no puede salir
    if (membership[0].role === "admin") {
      const [adminCount] = await pool.execute(
        "SELECT COUNT(*) as count FROM GroupMembers WHERE group_id = ? AND role = 'admin'",
        [id],
      );

      const [memberCount] = await pool.execute(
        "SELECT COUNT(*) as count FROM GroupMembers WHERE group_id = ?",
        [id],
      );

      if (adminCount[0].count === 1 && memberCount[0].count > 1) {
        return res.status(400).json({
          success: false,
          message: "Eres el único admin. Asigna otro admin antes de salir.",
        });
      }

      // Si es el único miembro (admin y único), eliminar el grupo
      if (memberCount[0].count === 1) {
        await pool.execute("DELETE FROM `Groups` WHERE id = ?", [id]);
        return res.status(200).json({
          success: true,
          message: "Grupo eliminado (erás el único miembro).",
        });
      }
    }

    await pool.execute(
      "DELETE FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
      [id, userPhone],
    );

    return res
      .status(200)
      .json({ success: true, message: "Saliste del grupo." });
  } catch (error) {
    console.error("leaveGroup error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al salir del grupo." });
  }
});

// Dar/quitar permiso de agregar miembros
router.put(
  "/groups/:id/members/:phone/permissions",
  checkToken,
  async (req, res) => {
    try {
      const { id, phone } = req.params;
      const { can_add_members } = req.body;
      const userPhone = req.user.phone;

      // Solo admin puede cambiar permisos
      const [membership] = await pool.execute(
        "SELECT role FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
        [id, userPhone],
      );

      if (membership.length === 0 || membership[0].role !== "admin") {
        return res.status(403).json({
          success: false,
          message: "Solo los admins pueden cambiar permisos.",
        });
      }

      // Verificar que el miembro target existe
      const [target] = await pool.execute(
        "SELECT id FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
        [id, phone],
      );

      if (target.length === 0) {
        return res.status(404).json({
          success: false,
          message: "El usuario no es miembro del grupo.",
        });
      }

      await pool.execute(
        "UPDATE GroupMembers SET can_add_members = ? WHERE group_id = ? AND user_phone = ?",
        [can_add_members ? 1 : 0, id, phone],
      );

      return res
        .status(200)
        .json({ success: true, message: "Permisos actualizados." });
    } catch (error) {
      console.error("updatePermissions error:", error);
      return res
        .status(500)
        .json({ success: false, message: "Error al actualizar permisos." });
    }
  },
);

// Marcar mensajes de grupo como leídos
router.post("/groups/:id/messages/read", checkToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { messageIds } = req.body;
    const userPhone = req.user.phone;

    if (!messageIds || !Array.isArray(messageIds) || messageIds.length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "messageIds es requerido." });
    }

    // Verificar que es miembro
    const [membership] = await pool.execute(
      "SELECT id FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
      [id, userPhone],
    );

    if (membership.length === 0) {
      return res
        .status(403)
        .json({ success: false, message: "No eres miembro de este grupo." });
    }

    // Insertar registros de lectura (ignorar duplicados)
    const values = messageIds.map((msgId) => [msgId, userPhone]);
    const placeholders = values.map(() => "(?, ?)").join(",");

    await pool.execute(
      `INSERT IGNORE INTO GroupMessageReadStatus (message_id, user_phone) VALUES ${placeholders}`,
      values.flat(),
    );

    // Obtener quiénes leyeron cada mensaje
    const msgPlaceholders = messageIds.map(() => "?").join(",");
    const [readers] = await pool.execute(
      `SELECT message_id, user_phone, read_at
       FROM GroupMessageReadStatus
       WHERE message_id IN (${msgPlaceholders})`,
      messageIds,
    );

    return res.status(200).json({ success: true, readers });
  } catch (error) {
    console.error("markGroupMessagesRead error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Error al marcar mensajes." });
  }
});

// Obtener quiénes leyeron un mensaje específico
router.get(
  "/groups/:id/messages/:messageId/readers",
  checkToken,
  async (req, res) => {
    try {
      const { id, messageId } = req.params;
      const userPhone = req.user.phone;

      // Verificar que es miembro
      const [membership] = await pool.execute(
        "SELECT id FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
        [id, userPhone],
      );

      if (membership.length === 0) {
        return res
          .status(403)
          .json({ success: false, message: "No eres miembro de este grupo." });
      }

      const [readers] = await pool.execute(
        `SELECT grs.user_phone, u.name, u.profile_pic, grs.read_at
       FROM GroupMessageReadStatus grs
       LEFT JOIN Users u ON grs.user_phone = u.phone
       WHERE grs.message_id = ?`,
        [messageId],
      );

      // Obtener total de miembros para saber cuántos NO leyeron
      const [memberCount] = await pool.execute(
        "SELECT COUNT(*) as total FROM GroupMembers WHERE group_id = ?",
        [id],
      );

      // Obtener el remitente (siempre contamos como "leído" para él)
      const [sender] = await pool.execute(
        "SELECT sender_phone FROM GroupMessages WHERE id = ?",
        [messageId],
      );

      return res.status(200).json({
        success: true,
        readers,
        totalMembers: memberCount[0].total,
        senderPhone: sender.length > 0 ? sender[0].sender_phone : null,
      });
    } catch (error) {
      console.error("getGroupMessageReaders error:", error);
      return res
        .status(500)
        .json({ success: false, message: "Error al obtener readers." });
    }
  },
);

// ── Rutas de administración (WhatsApp) ──────────────────────────
// Obtiene el estado de la conexión, QR y código de vinculación (solo admin)
router.get("/whatsapp-qr", checkAdminToken, async (req, res) => {
  const qr = getQR();
  const status = getConnectionStatus();
  const pCode = getPairingCode();

  const base = {
    connected: status === "connected",
    status,
    pairingCode: pCode || null,
  };

  if (status === "waiting_pairing_code" && pCode) {
    return res.status(200).json({ ...base, qr: null });
  }

  if (!qr) {
    return res.status(200).json({ ...base, qr: null });
  }

  try {
    const { toDataURL } = await import("qrcode");
    const qrSvg = await toDataURL(qr, { width: 300 });
    res.status(200).json({ ...base, connected: false, qr: qrSvg });
  } catch (err) {
    res
      .status(500)
      .json({ ...base, connected: false, error: "Error generando QR" });
  }
});

// Genera un código de vinculación para la sesión central (solo admin)
router.post("/whatsapp-pairing-code", checkAdminToken, async (req, res) => {
  const requestId = randomUUID();
  let phone;
  try {
    phone = normalizeWhatsAppPairingPhone(req.body?.phone);
  } catch (error) {
    console.warn("[Admin WhatsApp pairing] Invalid phone format.", {
      requestId,
      error: error.message,
    });
    return res.status(400).json({
      success: false,
      requestId,
      error: error.message,
    });
  }

  const digits = phone.slice(1);
  console.info("[Admin WhatsApp pairing] Request accepted.", {
    requestId,
    phone: `${phone.slice(0, 3)}${"*".repeat(Math.max(0, digits.length - 5))}${digits.slice(-2)}`,
    digitCount: digits.length,
  });
  try {
    const { code, pairingRequestId } = await requestCentralPairingCode(
      phone,
      requestId,
    );
    console.info("[Admin WhatsApp pairing] Code delivered to Admin.", {
      requestId,
      pairingRequestId,
    });
    return res.status(200).json({
      success: true,
      requestId,
      status: "waiting_pairing_code",
      phone,
      pairingCode: code,
    });
  } catch (error) {
    console.error("[Admin WhatsApp pairing] Request failed.", {
      requestId,
      errorName: error?.name,
      error: error?.message,
    });
    return res.status(503).json({
      success: false,
      requestId,
      error: error.message || "No se pudo generar el código de vinculación.",
    });
  }
});

// Fuerza la reconexión de la sesión central / regenera QR (solo admin)
router.post("/whatsapp-connect", checkAdminToken, async (req, res) => {
  try {
    const result = await forceCentralConnect();
    let qrSvg = null;
    if (result.qr) {
      try {
        const { toDataURL } = await import("qrcode");
        qrSvg = await toDataURL(result.qr, { width: 300 });
      } catch {
        /* qr no convertido */
      }
    }
    return res.status(200).json({
      success: true,
      status: result.status,
      qr: qrSvg,
    });
  } catch (error) {
    console.error("Error forzando reconexión central:", error);
    return res.status(503).json({
      success: false,
      error: error.message || "No se pudo iniciar la conexión.",
    });
  }
});

// Cierra la sesión de WhatsApp (solo admin)
router.post("/whatsapp-logout", checkAdminToken, async (req, res) => {
  try {
    await logoutWhatsApp();
    res.status(200).json({
      success: true,
      message: "Sesión de WhatsApp cerrada correctamente.",
    });
  } catch (error) {
    console.error("Error en whatsapp-logout:", error);
    res
      .status(500)
      .json({ success: false, error: "Error al cerrar sesión de WhatsApp." });
  }
});

// Estado de la cola de mensajes (solo admin)
router.get("/whatsapp-queue", checkAdminToken, (req, res) => {
  const status = getQueueStatus();
  res.json({ success: true, ...status });
});

// ── WhatsApp personal del usuario autenticado ───────────────────
router.get(
  "/me/whatsapp/status",
  checkToken,
  checkPersonalUserToken,
  async (req, res) => {
    try {
      // SOLO leer estado actual, NO iniciar nueva conexión
      // La conexión automática se inicia en /me/whatsapp/auto-connect; este GET solo consulta el estado.
      const state = getUserWhatsAppStatus(req.user.id);
      const qr = state.qr
        ? await (await import("qrcode")).toDataURL(state.qr, { width: 300 })
        : null;

      // Método de autenticación elegido previamente por el usuario
      let authMode = null;
      try {
        const [rows] = await pool.execute(
          "SELECT whatsapp_auth_mode FROM Users WHERE id = ? LIMIT 1",
          [req.user.id],
        );
        authMode = rows[0]?.whatsapp_auth_mode || null;
      } catch (dbError) {
        console.log(
          `ℹ️ No se pudo leer whatsapp_auth_mode: ${dbError.message}`,
        );
      }

      if (state.status === "phone_mismatch") {
        return res.status(409).json({
          success: false,
          status: state.status,
          connected: false,
          qr: null,
          authMode,
          error: state.error,
          code: PHONE_MISMATCH_CODE,
        });
      }
      res.json({
        success: true,
        connected: state.status === "connected",
        status: state.status,
        qr,
        pairingCode: state.pairingCode,
        error: state.error || null,
        pairingExpired: Boolean(state.pairingExpired),
        authMode,
        ownerPhone: state.ownerPhone,
        reconnectAttempts: state.reconnectAttempts,
        lastDisconnect: state.lastDisconnect,
      });
    } catch (error) {
      if (error.code === USER_IDENTITY_MISMATCH_CODE) {
        return res
          .status(403)
          .json({ success: false, error: error.message, code: error.code });
      }
      console.error("❌ GET /me/whatsapp/status falló:", {
        userId: req.user?.id,
        message: error.message,
        stack: error.stack,
      });
      res.status(500).json({
        success: false,
        message: "No se pudo obtener estado de WhatsApp",
      });
    }
  },
);

router.post(
  "/me/whatsapp/auto-connect",
  checkToken,
  checkPersonalUserToken,
  async (req, res) => {
    try {
      await ensureUserWhatsApp(req.user.id, req.user.phone);
      const state = getUserWhatsAppStatus(req.user.id);
      if (state.status === "phone_mismatch") {
        return res.status(409).json({
          success: false,
          connected: false,
          status: state.status,
          error: state.error,
          code: PHONE_MISMATCH_CODE,
        });
      }
      return res.json({
        success: true,
        connected: state.status === "connected",
        status: state.status,
      });
    } catch (error) {
      if (error.code === USER_IDENTITY_MISMATCH_CODE) {
        return res.status(403).json({
          success: false,
          error: error.message,
          code: error.code,
        });
      }
      console.error("❌ POST /me/whatsapp/auto-connect falló:", {
        userId: req.user?.id,
        phone: req.user?.phone,
        message: error.message,
        stack: error.stack,
      });
      return res.status(500).json({
        success: false,
        message: "No se pudo iniciar la conexión automática de WhatsApp.",
      });
    }
  },
);

// Inicia conexión con QR y guarda la preferencia del usuario
router.post(
  "/me/whatsapp/connect",
  checkToken,
  checkPersonalUserToken,
  async (req, res) => {
    try {
      // Si había una sesión esperando código de vinculación, hay que tumbarla:
      // ensureUserWhatsApp haría early-return y no cambiaría al modo QR.
      const before = getUserWhatsAppStatus(req.user.id);
      if (before.status === "waiting_pairing_code" || req.body?.force) {
        await logoutUserWhatsApp(req.user.id);
      }
      await ensureUserWhatsApp(req.user.id, req.user.phone);
      await saveWhatsAppAuthMode(req.user.id, "qr");
      const state = getUserWhatsAppStatus(req.user.id);
      const qr = state.qr
        ? await (await import("qrcode")).toDataURL(state.qr, { width: 300 })
        : null;
      res.json({
        success: true,
        connected: state.status === "connected",
        status: state.status,
        qr,
        pairingCode: state.pairingCode,
        authMode: "qr",
      });
    } catch (error) {
      if (error.code === USER_IDENTITY_MISMATCH_CODE) {
        return res
          .status(403)
          .json({ success: false, error: error.message, code: error.code });
      }
      console.error("❌ POST /me/whatsapp/connect falló:", {
        userId: req.user?.id,
        phone: req.user?.phone,
        force: req.body?.force,
        message: error.message,
        stack: error.stack,
      });
      res.status(500).json({
        success: false,
        message:
          process.env.NODE_ENV === "production"
            ? "No se pudo iniciar WhatsApp"
            : `No se pudo iniciar WhatsApp: ${error.message}`,
      });
    }
  },
);

router.post(
  "/me/whatsapp/pairing-code",
  checkToken,
  checkPersonalUserToken,
  async (req, res) => {
    try {
      const pairingCode = await requestUserWhatsAppPairingCode(
        req.user.id,
        req.user.phone,
      );
      await saveWhatsAppAuthMode(req.user.id, "code");
      return res.json({
        success: true,
        status: "waiting_pairing_code",
        pairingCode,
        authMode: "code",
      });
    } catch (error) {
      console.error(
        "Error generando código de vinculación de WhatsApp:",
        error,
      );
      return res.status(503).json({
        success: false,
        message:
          error.message || "No se pudo generar el código de vinculación.",
      });
    }
  },
);

router.post(
  "/me/whatsapp/logout",
  checkToken,
  checkPersonalUserToken,
  async (req, res) => {
    try {
      await logoutUserWhatsApp(req.user.id);
      // Si el cliente lo pide, olvida también el método elegido (código/QR)
      // para volver a mostrar la pantalla de dos botones.
      if (req.body?.forgetMethod) {
        try {
          await pool.execute(
            "UPDATE Users SET whatsapp_auth_mode = NULL WHERE id = ?",
            [req.user.id],
          );
        } catch (dbError) {
          console.log(
            `ℹ️ No se pudo limpiar whatsapp_auth_mode: ${dbError.message}`,
          );
        }
      }
      res.json({ success: true, status: "disconnected" });
    } catch (error) {
      res
        .status(500)
        .json({ success: false, message: "No se pudo cerrar WhatsApp" });
    }
  },
);

router.post(
  "/me/whatsapp/send",
  checkToken,
  checkPersonalUserToken,
  async (req, res) => {
    const { phone, text } = req.body;
    if (!phone || !text?.trim())
      return res
        .status(400)
        .json({ success: false, message: "phone y text son requeridos" });
    try {
      const result = await sendUserWhatsAppMessage(
        req.user.id,
        phone,
        text.trim(),
        req.user.phone,
      );
      res.json({ success: true, messageId: result.key?.id });
    } catch (error) {
      res.status(503).json({ success: false, message: error.message });
    }
  },
);

// ── Rutas de sincronización de mensajes ──────────────────────────
// Marca mensajes como leídos (sincronización inversa: Switchear → WhatsApp)
router.post("/messages/read", checkToken, async (req, res) => {
  try {
    const { senderPhone, messageIds } = req.body;
    const userPhone = req.user.phone;

    if (
      !senderPhone ||
      !messageIds ||
      !Array.isArray(messageIds) ||
      messageIds.length === 0
    ) {
      return res.status(400).json({
        success: false,
        message: "senderPhone y messageIds (array) son requeridos.",
      });
    }

    const result = await markMessagesAsReadFromSwitchear(
      senderPhone,
      userPhone,
      messageIds,
    );

    if (result.success) {
      return res.status(200).json({
        success: true,
        message: `${result.markedCount} mensajes marcados como leídos.`,
        markedCount: result.markedCount,
      });
    } else {
      return res.status(500).json({
        success: false,
        message: "Error al marcar mensajes como leídos.",
      });
    }
  } catch (error) {
    console.error("markMessagesRead error:", error);
    return res.status(500).json({
      success: false,
      message: "Error al marcar mensajes como leídos.",
    });
  }
});

// Obtiene mensajes no leídos para un usuario
router.get("/messages/unread", checkToken, async (req, res) => {
  try {
    const userPhone = req.user.phone;

    const [messages] = await pool.execute(
      `SELECT m.*, u.name as sender_name
       FROM Messages m
       LEFT JOIN Users u ON m.sender_phone = u.phone
       WHERE m.receiver_phone = ? AND m.is_read = 0
       ORDER BY m.created_at ASC`,
      [userPhone],
    );

    return res.status(200).json({
      success: true,
      messages,
      count: messages.length,
    });
  } catch (error) {
    console.error("getUnreadMessages error:", error);
    return res.status(500).json({
      success: false,
      message: "Error al obtener mensajes no leídos.",
    });
  }
});

export default router;
