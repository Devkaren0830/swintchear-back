import { Router } from "express";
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
import {
  getQR,
  getConnectionStatus,
  logoutWhatsApp,
  getQueueStatus,
} from "../libs/whatsapp.js";
import {
  ensureUserWhatsApp,
  getUserWhatsAppStatus,
  logoutUserWhatsApp,
  sendUserWhatsAppMessage,
  normalizePhoneNumber,
  PHONE_MISMATCH_CODE,
  USER_IDENTITY_MISMATCH_CODE,
} from "../libs/userWhatsAppManager.js";

const router = Router();
const svc = new WhatsAppService();

// Admin JWTs are valid for administration routes but never identify a
// personal WhatsApp session. Keep userId and phone bound to the same JWT.
const checkPersonalUserToken = (req, res, next) => {
  if (
    req.user?.role === "admin"
    || req.user?.id == null
    || !normalizePhoneNumber(req.user?.phone)
  ) {
    return res.status(403).json({
      success: false,
      error: "Se requiere una sesión de usuario para gestionar WhatsApp.",
    });
  }
  next();
};

// Rate limiter estricto para autenticación: 15 requests por 15 minutos por IP
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: {
    success: false,
    message:
      "Demasiados intentos de autenticación. Intenta de nuevo más tarde.",
  },
  standardHeaders: true,
  legacyHeaders: false,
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

// Envía el OTP al número
router.post("/send-otp", authLimiter, (req, res) => svc.sendOTP(req, res));

// Verifica el OTP y devuelve el JWT
router.post("/verify-otp", authLimiter, (req, res) => svc.verifyOTP(req, res));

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
    return res
      .status(500)
      .json({ success: false, error: "Error al procesar la transcripción" });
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
    const groupWorkspace = validWorkspaces.includes(workspace) ? workspace : "personal";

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
// Obtiene el estado de la conexión y el QR (solo admin)
router.get("/whatsapp-qr", checkAdminToken, async (req, res) => {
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
router.get("/me/whatsapp/status", checkToken, checkPersonalUserToken, async (req, res) => {
  try {
    await ensureUserWhatsApp(req.user.id, req.user.phone);
    const state = getUserWhatsAppStatus(req.user.id);
    const qr = state.qr ? await (await import("qrcode")).toDataURL(state.qr, { width: 300 }) : null;
    if (state.status === "phone_mismatch") {
      return res.status(409).json({
        success: false,
        status: state.status,
        connected: false,
        qr: null,
        error: state.error,
        code: PHONE_MISMATCH_CODE,
      });
    }
    res.json({ success: true, connected: state.status === "connected", status: state.status, qr });
  } catch (error) {
    if (error.code === USER_IDENTITY_MISMATCH_CODE) {
      return res.status(403).json({ success: false, error: error.message, code: error.code });
    }
    res.status(500).json({ success: false, message: "No se pudo iniciar WhatsApp" });
  }
});

router.post("/me/whatsapp/logout", checkToken, checkPersonalUserToken, async (req, res) => {
  try {
    await logoutUserWhatsApp(req.user.id);
    res.json({ success: true, status: "disconnected" });
  } catch (error) {
    res.status(500).json({ success: false, message: "No se pudo cerrar WhatsApp" });
  }
});

router.post("/me/whatsapp/send", checkToken, checkPersonalUserToken, async (req, res) => {
  const { phone, text } = req.body;
  if (!phone || !text?.trim()) return res.status(400).json({ success: false, message: "phone y text son requeridos" });
  try {
    const result = await sendUserWhatsAppMessage(req.user.id, phone, text.trim(), req.user.phone);
    res.json({ success: true, messageId: result.key?.id });
  } catch (error) {
    res.status(503).json({ success: false, message: error.message });
  }
});

export default router;
