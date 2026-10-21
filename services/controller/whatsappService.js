import crypto from "crypto";
import dotenv from "dotenv";
import pool from "../libs/db.js";
import { isValidTimeZone } from "../libs/notificationSchedule.js";
import Utils_DB from "../utils/utils_db.js";
import { generateToken } from "../libs/jwt.js";
import { isValidPhoneNumber } from "libphonenumber-js";
import {
  sendWhatsAppMessage,
  getConnectionStatus,
  markNumberAsVerified,
} from "../libs/whatsapp.js";
import {
  peekSendLimit,
  commitSendLimit,
  getSendLimitRemaining,
  formatWaitTime,
} from "../libs/otpRateLimit.js";

dotenv.config();

/** Genera un OTP de 6 dígitos de forma criptográficamente segura */
function generateOTP() {
  const buffer = crypto.randomBytes(3);
  const num = parseInt(buffer.toString("hex"), 16) % 1000000;
  return String(num).padStart(6, "0");
}

/** Envía la respuesta estándar de "límite alcanzado" con Retry-After. */
function sendRateLimited(res, retryAfterMs) {
  res.set("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  return res.status(429).json({
    success: false,
    message: `Has solicitado demasiados códigos. Vuelve a intentar en ${formatWaitTime(retryAfterMs)}.`,
    retryAfterMs,
  });
}

// ── Límite de intentos de verificación (5 por código) ──────────
const OTP_MAX_ATTEMPTS = 5;

/**
 * Envía el OTP por Telegram usando la Bot API.
 * Requiere TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID en .env
 */
async function sendOTPByTelegram(code, fullPhone) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) {
    console.log(`✈️ [Telegram Simulado] OTP para ${fullPhone}: [ ${code} ]`);
    return true;
  }

  const message = `🔐 *Switchear — Código de Verificación*\n\nTu código para el número \`${fullPhone}\` es:\n\n🔑 *${code}*\n\n⏳ _Expira en 5 minutos_`;

  try {
    const response = await fetch(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: message,
          parse_mode: "Markdown",
        }),
      },
    );
    if (!response.ok) {
      console.error("❌ [Telegram] Error de la API:", await response.text());
      return false;
    }
    console.log(`✈️ [Telegram] OTP enviado a chat ${chatId} para ${fullPhone}`);
    return true;
  } catch (err) {
    console.error("❌ [Telegram] Error al enviar:", err.message);
    console.log(`✈️ [Telegram Fallback] OTP para ${fullPhone}: [ ${code} ]`);
    return false;
  }
}

/**
 * Envía el OTP por WhatsApp usando Baileys.
 * Usa mensajes randomizados para evitar detección de templates.
 * @param {string} code - Código OTP
 * @param {string} fullPhone - Número completo del destinatario
 * @param {string} [senderPhone] - Número del remitente (para tracking de estado)
 */
async function sendOTPByWhatsApp(code, fullPhone, senderPhone = null) {
  const status = getConnectionStatus();

  if (status !== "connected") {
    console.log(
      `📱 [WhatsApp] No conectado (status: ${status}). OTP para ${fullPhone}: [ ${code} ]`,
    );
    return false;
  }

  try {
    // Formatos de código variados para evitar detección
    const codeFormats = [
      code,
      code.split("").join(" "),
      code.replace(/(\d{2})(\d{2})(\d{2})/, "$1-$2-$3"),
    ];
    const randomCode =
      codeFormats[Math.floor(Math.random() * codeFormats.length)];

    // Mensajes variados (cambian cada vez para evitar fingerprint de texto)
    const templates = [
      `Hey! Tu código de Switchear es *${randomCode}*. Vence en 5 min.`,
      `Tu código: *${randomCode}*\nSwitchear — úsalo antes de que expire (5 min).`,
      `*${randomCode}* es tu código de verificación de Switchear.\nNo lo compartas con nadie.`,
      `Switchear aquí 👋\nTu código es *${randomCode}*. Válido por 5 minutos.`,
      `Código de Switchear: *${randomCode}*\nExpira en 5 minutos. ¡No lo compartas!`,
      `Hola! Usá *${randomCode}* para verificar tu cuenta en Switchear (5 min).`,
      `Verificación Switchear 🔑\nCódigo: *${randomCode}*\nTiempo: 5 minutos.`,
      `Necesitás este código: *${randomCode}*\nPara tu cuenta de Switchear. Válido 5 min.`,
      `Listo! Tu código es\n*${randomCode}*\nIngresalo en Switchear antes de que expire.`,
      `Confirmación Switchear\nCódigo → *${randomCode}*\nExpira pronto, usalo ya.`,
    ];
    const message = templates[Math.floor(Math.random() * templates.length)];

    await sendWhatsAppMessage(fullPhone, message, senderPhone, true);
    console.log(`📱 [WhatsApp/Baileys] OTP enviado con éxito a ${fullPhone}`);
    return true;
  } catch (err) {
    console.error("❌ [WhatsApp/Baileys] Error al enviar:", err.message);
    return false;
  }
}

/**
 * Service to handle WhatsApp OTP authentication.
 */
class WhatsAppService {
  _db = new Utils_DB(pool);

  /**
   * POST /api/send-otp
   * Registra o actualiza el usuario con un nuevo OTP.
   * Acepta `deliveryMethod` para elegir el canal: "whatsapp" | "telegram".
   */
  async sendOTP(req, res) {
    try {
      const { phoneNumber, countryCode, deliveryMethod } = req.body;

      if (!phoneNumber || !countryCode) {
        return res.status(400).json({
          success: false,
          message: "phoneNumber y countryCode son requeridos",
        });
      }

      const method = deliveryMethod || "whatsapp";
      if (method === "email") {
        return res.status(503).json({
          success: false,
          message:
            "El envío de códigos por correo está temporalmente desactivado. Selecciona WhatsApp.",
        });
      }

      const fullPhone = `${countryCode}${phoneNumber}`;

      if (!isValidPhoneNumber(fullPhone)) {
        return res.status(400).json({
          success: false,
          message:
            "El número de teléfono ingresado no es válido para ese país.",
        });
      }

      // Rate limit: máximo 3 envíos exitosos por número cada 10 minutos.
      // Solo se consulta aquí; el cupo se consume después de enviar (commit).
      const limit = peekSendLimit(fullPhone);
      if (!limit.allowed) {
        return sendRateLimited(res, limit.retryAfterMs);
      }

      const code = generateOTP();
      const otpData = JSON.stringify({
        code,
        exp: Date.now() + 1000 * 60 * 5, // expira en 5 minutos
        attempts: 0,
      });

      // Buscar si el usuario ya existe
      const existing = await this._db.select("Users", { phone: fullPhone });

      if (existing.length > 0) {
        if (existing[0].account_status === "blocked") {
          return res.status(403).json({
            success: false,
            message: "Esta cuenta está bloqueada. Contacta al administrador.",
          });
        }
        // Actualizar OTP existente
        await this._db.update(
          "Users",
          { otp_code: otpData },
          { phone: fullPhone },
        );
      } else {
        // Crear nuevo usuario
        await this._db.insert("Users", { phone: fullPhone, otp_code: otpData });
      }

      // Enviar según el método seleccionado
      let sent = false;
      switch (method) {
        case "telegram":
          sent = await sendOTPByTelegram(code, fullPhone);
          break;
        case "whatsapp":
        default:
          // Pasar el teléfono del usuario para tracking de estado
          sent = await sendOTPByWhatsApp(code, fullPhone, req.user?.phone);
          break;
      }

      // Si el envío realmente falló, devolver error para que el front no
      // avance. NO se consume el cupo: un fallo de SMTP/reintento no debe
      // bloquear al usuario con un 429.
      if (!sent) {
        return res.status(503).json({
          success: false,
          message:
            "No se pudo enviar el código de verificación. Intenta de nuevo más tarde.",
          retryAfterMs: 0,
        });
      }

      // Envío exitoso (o modo simulado en desarrollo): recién ahora consume el cupo
      commitSendLimit(fullPhone);

      const methodLabels = {
        whatsapp: "WhatsApp",
        telegram: "Telegram",
      };

      return res.status(200).json({
        success: true,
        message: `Código enviado correctamente por ${methodLabels[method] || method}`,
        deliveryMethod: method,
      });
    } catch (error) {
      console.error("sendOTP error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al enviar el código OTP",
        detalles: error.message || error, // 👈 Esto le manda el motivo real a tu frontend
      });
    }
  }

  /**
   * POST /api/verify-otp
   * Verifica el código, activa la cuenta y devuelve un JWT.
   */
  async verifyOTP(req, res) {
    try {
      const { phoneNumber, countryCode, code } = req.body;

      if (!phoneNumber || !countryCode || !code) {
        return res.status(400).json({
          success: false,
          message: "phoneNumber, countryCode y code son requeridos",
        });
      }

      const fullPhone = `${countryCode}${phoneNumber}`;
      const users = await this._db.select("Users", { phone: fullPhone });

      if (users.length === 0) {
        return res.status(404).json({
          success: false,
          message: "Número no registrado. Solicita un código primero.",
        });
      }

      const user = users[0];
      if (user.account_status === "blocked") {
        return res.status(403).json({
          success: false,
          message: "Esta cuenta está bloqueada. Contacta al administrador.",
        });
      }
      const otpData = JSON.parse(user.otp_code);

      // Bloqueado por demasiados intentos fallidos
      if (otpData.blocked) {
        const waitMs = getSendLimitRemaining(fullPhone);
        if (waitMs > 0) {
          res.set("Retry-After", String(Math.ceil(waitMs / 1000)));
        }
        return res.status(429).json({
          success: false,
          message:
            waitMs > 0
              ? `Demasiados intentos fallidos. Podrás solicitar un nuevo código en ${formatWaitTime(waitMs)}.`
              : "Demasiados intentos fallidos. Solicita un nuevo código.",
          retryAfterMs: waitMs,
        });
      }

      // Verificar expiración
      if (Date.now() > otpData.exp) {
        return res.status(400).json({
          success: false,
          message: "El código ha expirado. Solicita uno nuevo.",
        });
      }

      // Verificar código
      if (String(otpData.code) !== String(code)) {
        const attempts = (otpData.attempts || 0) + 1;
        const blocked = attempts >= OTP_MAX_ATTEMPTS;
        await this._db.update(
          "Users",
          { otp_code: JSON.stringify({ ...otpData, attempts, blocked }) },
          { phone: fullPhone },
        );
        if (blocked) {
          const waitMs = getSendLimitRemaining(fullPhone);
          if (waitMs > 0) {
            res.set("Retry-After", String(Math.ceil(waitMs / 1000)));
          }
          return res.status(429).json({
            success: false,
            message:
              waitMs > 0
                ? `Demasiados intentos fallidos. Podrás solicitar un nuevo código en ${formatWaitTime(waitMs)}.`
                : "Demasiados intentos fallidos. Solicita un nuevo código.",
            retryAfterMs: waitMs,
          });
        }
        return res.status(400).json({
          success: false,
          message: "Código incorrecto",
          attemptsLeft: OTP_MAX_ATTEMPTS - attempts,
        });
      }

      // Activar cuenta y limpiar OTP usado
      await this._db.update(
        "Users",
        { account_status: "active" },
        { phone: fullPhone },
      );

      // Marcar número como verificado para rate limiting
      markNumberAsVerified(fullPhone);

      // Generar JWT
      const token = generateToken({
        id: user.id,
        phone: user.phone,
        name: user.name,
      });

      return res.status(200).json({
        success: true,
        message: "Cuenta verificada correctamente",
        token,
      });
    } catch (error) {
      console.error("verifyOTP error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al verificar el código",
      });
    }
  }

  /**
   * GET /api/contacts
   * Obtiene la lista de conversaciones creadas/iniciadas (donde hay mensajes) y los contactos guardados,
   * con su último mensaje si lo hay.
   */
  async getContacts(req, res) {
    try {
      const currentUserPhone = req.user.phone;
      const query = `
        SELECT 
          u.id, 
          u.phone, 
          COALESCE(c.contact_name, u.name, u.phone) AS name, 
          c.workspace,
          u.account_status,
          u.last_seen,
          (blocks.id IS NOT NULL) AS is_blocked_by_me,
          (reports.id IS NOT NULL) AS has_reported,
          m.text AS last_message,
          m.type AS last_message_type,
          m.created_at AS last_message_time,
          m.sender_phone AS last_message_sender,
          m.is_read AS last_message_read,
          m.id AS last_message_id,
          COALESCE(unread.cnt, 0) AS unread_count
        FROM Users u
        LEFT JOIN Contacts c ON c.user_phone = ? AND c.contact_phone = u.phone
        LEFT JOIN UserBlocks blocks
          ON blocks.blocker_user_id = ? AND blocks.blocked_user_id = u.id
        LEFT JOIN UserReports reports
          ON reports.reporter_user_id = ? AND reports.reported_user_id = u.id
        LEFT JOIN (
          SELECT 
            CASE 
              WHEN sender_phone = ? THEN receiver_phone 
              ELSE sender_phone 
            END AS contact_phone,
            MAX(id) as max_id
          FROM Messages
          WHERE sender_phone = ? OR receiver_phone = ?
          GROUP BY contact_phone
        ) last_msg_ids ON u.phone = last_msg_ids.contact_phone
        LEFT JOIN Messages m ON last_msg_ids.max_id = m.id
        LEFT JOIN (
          SELECT sender_phone, COUNT(*) AS cnt
          FROM Messages
          WHERE receiver_phone = ? AND is_read = 0
          GROUP BY sender_phone
        ) unread ON u.phone = unread.sender_phone
        WHERE c.id IS NOT NULL OR last_msg_ids.contact_phone IS NOT NULL
      `;
      const [rows] = await pool.execute(query, [
        currentUserPhone,
        req.user.id,
        req.user.id,
        currentUserPhone,
        currentUserPhone,
        currentUserPhone,
        currentUserPhone,
      ]);

      const contacts = rows.map((row) => ({
        ...row,
        last_message:
          row.last_message_type === "audio"
            ? "🎤 Mensaje de voz"
            : row.last_message_type === "image"
              ? "🖼️ Foto"
              : row.last_message_type === "video"
                ? "🎬 Video"
                : row.last_message,
      }));

      return res.status(200).json({
        success: true,
        contacts,
      });
    } catch (error) {
      console.error("getContacts error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al obtener contactos",
      });
    }
  }

  /**
   * POST /api/contacts/check
   * Verifica si un número de teléfono está registrado o guardado.
   */
  async checkContact(req, res) {
    try {
      const { phone } = req.body;
      const currentUserPhone = req.user.phone;

      if (!phone) {
        return res.status(400).json({
          success: false,
          message: "El número de teléfono es requerido.",
        });
      }

      // Limpiar espacios o guiones
      let cleanPhone = phone.replace(/[\s\-\(\)]/g, "");
      if (!cleanPhone.startsWith("+")) {
        cleanPhone = "+" + cleanPhone;
      }

      if (!isValidPhoneNumber(cleanPhone)) {
        return res.status(400).json({
          success: false,
          message: "El formato del número de teléfono ingresado no es válido.",
        });
      }

      const [rows] = await pool.execute(
        `SELECT u.id, u.phone, u.name AS user_name, c.contact_name, u.account_status 
         FROM Users u
         LEFT JOIN Contacts c ON c.user_phone = ? AND c.contact_phone = u.phone
         WHERE u.phone = ? OR u.phone = ?`,
        [currentUserPhone, phone, cleanPhone],
      );

      if (rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: "El número ingresado no está registrado en Switchear.",
        });
      }

      const user = rows[0];
      const displayName = user.contact_name || user.user_name || user.phone;
      return res.status(200).json({
        success: true,
        contact: {
          id: user.phone,
          phone: user.phone,
          accountStatus: user.account_status,
          name:
            user.phone === currentUserPhone
              ? `${displayName} (Tú)`
              : displayName,
          avatar: (displayName || "U").substring(0, 2).toUpperCase(),
          status: "online",
        },
      });
    } catch (error) {
      console.error("checkContact error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al verificar el número de teléfono.",
      });
    }
  }

  /**
   * POST /api/contacts
   * Guarda o actualiza un contacto para el usuario actual.
   */
  async saveContact(req, res) {
    try {
      const currentUserPhone = req.user.phone;
      const { phone, name, workspace } = req.body;

      if (!phone) {
        return res.status(400).json({
          success: false,
          message: "El número de teléfono es requerido.",
        });
      }

      // Limpiar espacios o guiones
      const cleanPhone = phone.replace(/[\s\-\(\)]/g, "");
      const contactName = name ? name.trim() : "";

      // 1. Asegurar que el contacto existe en la tabla de Users
      const users = await this._db.select("Users", { phone: cleanPhone });
      const accountStatus = users[0]?.account_status || "pending";
      if (users.length === 0) {
        // Insertar como pendiente
        await this._db.insert("Users", {
          phone: cleanPhone,
          name: contactName || null,
          account_status: "pending",
        });
      } else if (contactName && !users[0].name) {
        // Actualizar el nombre en la tabla Users si no tiene uno asignado
        await this._db.update(
          "Users",
          { name: contactName },
          { phone: cleanPhone },
        );
      }

      // 2. Guardar o actualizar la relación en Contacts
      await pool.execute(
        `INSERT INTO Contacts (user_phone, contact_phone, contact_name, workspace)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE contact_name = VALUES(contact_name), workspace = VALUES(workspace)`,
        [currentUserPhone, cleanPhone, contactName, workspace || "personal"],
      );

      const displayName = contactName || cleanPhone;
      return res.status(200).json({
        success: true,
        message: "Contacto guardado correctamente",
        contact: {
          id: cleanPhone,
          phone: cleanPhone,
          accountStatus,
          name:
            cleanPhone === currentUserPhone
              ? `${displayName} (Yo)`
              : displayName,
          avatar: (displayName || "U").substring(0, 2).toUpperCase(),
          status: "online",
          workspace: workspace || "personal",
        },
      });
    } catch (error) {
      console.error("saveContact error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al guardar el contacto.",
      });
    }
  }

  /**
   * DELETE /api/contacts/:phone
   * Elimina un contacto de la lista del usuario actual.
   */
  async deleteContact(req, res) {
    try {
      const currentUserPhone = req.user.phone;
      const { phone } = req.body;

      if (!phone) {
        return res.status(400).json({
          success: false,
          message: "El número de teléfono es requerido.",
        });
      }

      // No permitir eliminar a sí mismo
      if (phone === currentUserPhone) {
        return res.status(400).json({
          success: false,
          message: "No puedes eliminarte a ti mismo de tus contactos.",
        });
      }

      const [result] = await pool.execute(
        `DELETE FROM Contacts WHERE user_phone = ? AND contact_phone = ?`,
        [currentUserPhone, phone],
      );

      // Eliminamos la validación de affectedRows === 0 para que no devuelva 404.
      // Si el contacto solo existía en el historial de mensajes, la consulta no afectará filas en Contacts,
      // pero aún así queremos devolver un éxito para que el frontend lo remueva de la UI temporalmente.

      return res.status(200).json({
        success: true,
        message: "Contacto eliminado correctamente.",
      });
    } catch (error) {
      console.error("deleteContact error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al eliminar el contacto.",
      });
    }
  }

  async updateContactBlock(req, res) {
    const targetPhone = typeof req.params.phone === "string"
      ? req.params.phone.trim()
      : "";
    const reason = typeof req.body.reason === "string"
      ? req.body.reason.trim()
      : "";

    if (!targetPhone || targetPhone.length > 20) {
      return res.status(400).json({
        success: false,
        message: "No se pudo identificar el contacto.",
      });
    }
    if (reason.length < 3 || reason.length > 500) {
      return res.status(400).json({
        success: false,
        message: "Escribe un motivo de 3 a 500 caracteres.",
      });
    }

    try {
      const [targets] = await pool.execute(
        "SELECT id FROM Users WHERE phone = ? AND account_status = 'active'",
        [targetPhone],
      );
      const target = targets[0];
      if (!target || Number(target.id) === Number(req.user.id)) {
        return res.status(404).json({
          success: false,
          message: "No se encontró una cuenta válida para este contacto.",
        });
      }

      await pool.execute(
        `INSERT INTO UserBlocks (blocker_user_id, blocked_user_id, reason)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE reason = VALUES(reason), created_at = CURRENT_TIMESTAMP`,
        [req.user.id, target.id, reason],
      );
      return res.json({ success: true, isBlockedByMe: true });
    } catch (error) {
      console.error("No se pudo bloquear el contacto:", error);
      return res.status(500).json({
        success: false,
        message: "No se pudo completar la acción. Intenta de nuevo.",
      });
    }
  }

  async removeContactBlock(req, res) {
    const targetPhone = typeof req.params.phone === "string"
      ? req.params.phone.trim()
      : "";

    if (!targetPhone || targetPhone.length > 20) {
      return res.status(400).json({
        success: false,
        message: "No se pudo identificar el contacto.",
      });
    }

    try {
      await pool.execute(
        `DELETE blocks FROM UserBlocks blocks
         JOIN Users blocked ON blocked.id = blocks.blocked_user_id
         WHERE blocks.blocker_user_id = ? AND blocked.phone = ?`,
        [req.user.id, targetPhone],
      );
      return res.json({ success: true, isBlockedByMe: false });
    } catch (error) {
      console.error("No se pudo desbloquear el contacto:", error);
      return res.status(500).json({
        success: false,
        message: "No se pudo completar la acción. Intenta de nuevo.",
      });
    }
  }

  async reportContact(req, res) {
    const targetPhone = typeof req.params.phone === "string"
      ? req.params.phone.trim()
      : "";
    const reason = typeof req.body.reason === "string"
      ? req.body.reason.trim()
      : "";

    if (!targetPhone || targetPhone.length > 20) {
      return res.status(400).json({
        success: false,
        message: "No se pudo identificar el contacto.",
      });
    }
    if (reason.length < 3 || reason.length > 500) {
      return res.status(400).json({
        success: false,
        message: "Escribe un motivo de 3 a 500 caracteres.",
      });
    }

    try {
      const [targets] = await pool.execute(
        "SELECT id FROM Users WHERE phone = ? AND account_status = 'active'",
        [targetPhone],
      );
      const target = targets[0];
      if (!target || Number(target.id) === Number(req.user.id)) {
        return res.status(404).json({
          success: false,
          message: "No se encontró una cuenta válida para este contacto.",
        });
      }

      await pool.execute(
        `INSERT INTO UserReports (reporter_user_id, reported_user_id, reason)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE reason = VALUES(reason), created_at = CURRENT_TIMESTAMP`,
        [req.user.id, target.id, reason],
      );
      return res.json({ success: true, hasReported: true });
    } catch (error) {
      console.error("No se pudo reportar el contacto:", error);
      return res.status(500).json({
        success: false,
        message: "No se pudo completar la acción. Intenta de nuevo.",
      });
    }
  }

  /**
   * GET /api/notification-settings
   * Devuelve la configuración de notificaciones del usuario por workspace.
   */
  async getNotificationSettings(req, res) {
    try {
      const { phone } = req.user;
      const [rows] = await pool.execute(
        `SELECT workspace, enabled, days, start_time, end_time, time_zone
         FROM NotificationSettings
         WHERE user_phone = ?`,
        [phone],
      );

      const settings = rows.reduce((acc, row) => {
        acc[row.workspace] = {
          enabled: !!row.enabled,
          days: row.days ? row.days.split(",") : [],
          startTime: row.start_time,
          endTime: row.end_time,
          timeZone: row.time_zone || null,
        };
        return acc;
      }, {});

      return res
        .status(200)
        .json({ success: true, notificationSettings: settings });
    } catch (error) {
      console.error("getNotificationSettings error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al obtener la configuración de notificaciones.",
      });
    }
  }

  /**
   * POST /api/notification-settings
   * Guarda o actualiza la configuración de notificaciones para un workspace.
   */
  async saveNotificationSettings(req, res) {
    try {
      const { phone } = req.user;
      const {
        workspace,
        enabled,
        days,
        startTime,
        endTime,
        timeZone = "UTC",
      } = req.body;

      if (!workspace) {
        return res
          .status(400)
          .json({ success: false, message: "El workspace es requerido." });
      }

      const validWorkspaces = ["personal", "work", "family"];
      if (!validWorkspaces.includes(workspace)) {
        return res
          .status(400)
          .json({ success: false, message: "El workspace no es válido." });
      }
      if (!isValidTimeZone(timeZone)) {
        return res
          .status(400)
          .json({ success: false, message: "La zona horaria no es válida." });
      }
      const ws = workspace;
      const validDays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
      const dayList = Array.isArray(days)
        ? days
        : String(days || "")
            .split(",")
            .filter(Boolean);
      const normalizedDays = Array.from(
        new Set(
          dayList
            .map((day) => String(day).trim().toLowerCase())
            .filter((day) => validDays.includes(day)),
        ),
      ).join(",");
      const isValidTime = (value) =>
        typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
      if (!isValidTime(startTime) || !isValidTime(endTime)) {
        return res
          .status(400)
          .json({ success: false, message: "El horario no es válido." });
      }
      const validStartTime = startTime;
      const validEndTime = endTime;
      const isEnabled = enabled === false ? 0 : 1;

      await pool.execute(
        `INSERT INTO NotificationSettings (user_phone, workspace, enabled, days, start_time, end_time, time_zone)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), days = VALUES(days), start_time = VALUES(start_time), end_time = VALUES(end_time), time_zone = VALUES(time_zone)`,
        [phone, ws, isEnabled, normalizedDays, validStartTime, validEndTime, timeZone],
      );

      return res.status(200).json({
        success: true,
        notificationSettings: {
          [ws]: {
            enabled: Boolean(isEnabled),
            days: normalizedDays ? normalizedDays.split(",") : [],
            startTime: validStartTime,
            endTime: validEndTime,
            timeZone,
          },
        },
      });
    } catch (error) {
      console.error("saveNotificationSettings error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al guardar la configuración de notificaciones.",
      });
    }
  }

  /**
   * GET /api/quick-replies
   * Devuelve las respuestas rápidas del usuario (del workspace actual + las generales).
   */
  async getQuickReplies(req, res) {
    try {
      const { phone } = req.user;
      const [rows] = await pool.execute(
        `SELECT id, emoji, text, workspace, created_at
         FROM QuickReplies
         WHERE user_phone = ?
         ORDER BY created_at ASC`,
        [phone],
      );
      return res.status(200).json({ success: true, quickReplies: rows });
    } catch (error) {
      console.error("getQuickReplies error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al obtener respuestas rápidas.",
      });
    }
  }

  /**
   * POST /api/quick-replies
   * Crea una nueva respuesta rápida.
   */
  async saveQuickReply(req, res) {
    try {
      const { phone } = req.user;
      const { emoji, text, workspace } = req.body;
      if (!text || !text.trim()) {
        return res
          .status(400)
          .json({ success: false, message: "El texto es requerido." });
      }
      const validWorkspaces = ["personal", "work", "family", "general"];
      const ws = validWorkspaces.includes(workspace) ? workspace : "general";
      const [result] = await pool.execute(
        `INSERT INTO QuickReplies (user_phone, emoji, text, workspace) VALUES (?, ?, ?, ?)`,
        [phone, emoji || "💬", text.trim(), ws],
      );
      return res.status(201).json({
        success: true,
        quickReply: {
          id: result.insertId,
          emoji: emoji || "💬",
          text: text.trim(),
          workspace: ws,
        },
      });
    } catch (error) {
      console.error("saveQuickReply error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al guardar respuesta rápida.",
      });
    }
  }

  /**
   * DELETE /api/quick-replies/:id
   * Elimina una respuesta rápida del usuario.
   */
  async deleteQuickReply(req, res) {
    try {
      const { phone } = req.user;
      const { id } = req.params;
      const [result] = await pool.execute(
        `DELETE FROM QuickReplies WHERE id = ? AND user_phone = ?`,
        [id, phone],
      );
      if (result.affectedRows === 0) {
        return res
          .status(404)
          .json({ success: false, message: "Respuesta no encontrada." });
      }
      return res
        .status(200)
        .json({ success: true, message: "Eliminada correctamente." });
    } catch (error) {
      console.error("deleteQuickReply error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al eliminar respuesta rápida.",
      });
    }
  }
  async updateProfilePicture(req, res) {
    try {
      const { imageBase64 } = req.body;
      const currentUserPhone = req.user.phone;

      if (!imageBase64) {
        return res
          .status(400)
          .json({ success: false, message: "Imagen requerida" });
      }

      // Re-import locally to avoid top-level import conflicts if it's missing
      const { uploadImage } = await import("../utils/cloudinaryUpload.js");
      const imageUrl = await uploadImage(imageBase64);

      await this._db.update(
        "Users",
        { profile_pic: imageUrl },
        { phone: currentUserPhone },
      );

      return res.status(200).json({ success: true, profile_pic: imageUrl });
    } catch (error) {
      console.error("updateProfilePicture error:", error);
      return res
        .status(500)
        .json({ success: false, message: "Error al subir la imagen" });
    }
  }
}

export default WhatsAppService;
