import crypto from "crypto";
import dotenv from "dotenv";
import pool from "../libs/db.js";
import { emailTransporter } from "../libs/email.js";
import Utils_DB from "../utils/utils_db.js";
import { generateToken } from "../libs/jwt.js";
import { isValidPhoneNumber } from "libphonenumber-js";
import { sendWhatsAppMessage, getConnectionStatus, markNumberAsVerified } from "../libs/whatsapp.js";

dotenv.config();

/** Genera un OTP de 6 dígitos de forma criptográficamente segura */
function generateOTP() {
  const buffer = crypto.randomBytes(3);
  const num = parseInt(buffer.toString("hex"), 16) % 1000000;
  return String(num).padStart(6, "0");
}

// ── Rate limit de envío de OTP (3 por número cada 10 minutos) ──
const OTP_SEND_WINDOW_MS = 10 * 60 * 1000;
const OTP_SEND_MAX = 3;
const otpSendLimits = new Map();

function checkSendLimit(phone) {
  const now = Date.now();
  const entry = otpSendLimits.get(phone);

  if (!entry || now - entry.firstTs > OTP_SEND_WINDOW_MS) {
    otpSendLimits.set(phone, { firstTs: now, count: 1 });
    return { allowed: true, retryAfterMs: 0 };
  }

  if (entry.count >= OTP_SEND_MAX) {
    return {
      allowed: false,
      retryAfterMs: OTP_SEND_WINDOW_MS - (now - entry.firstTs),
    };
  }

  entry.count += 1;
  return { allowed: true, retryAfterMs: 0 };
}

// Cuánto falta para poder volver a enviar (sin consumir intentos)
function getSendLimitRemaining(phone) {
  const now = Date.now();
  const entry = otpSendLimits.get(phone);
  if (!entry || now - entry.firstTs > OTP_SEND_WINDOW_MS) return 0;
  if (entry.count >= OTP_SEND_MAX) {
    return OTP_SEND_WINDOW_MS - (now - entry.firstTs);
  }
  return 0;
}

function formatWaitTime(ms) {
  if (ms <= 0) return "ahora mismo";
  const minutes = Math.ceil(ms / 60000);
  if (minutes < 1) return "menos de un minuto";
  return `${minutes} minuto${minutes > 1 ? "s" : ""}`;
}

// ── Límite de intentos de verificación (5 por código) ──────────
const OTP_MAX_ATTEMPTS = 5;

/**
 * Envía el OTP por correo electrónico usando Nodemailer.
 * Requiere SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS en .env
 */
async function sendOTPByEmail(email, code, fullPhone) {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || `"Switchear" <${user}>`;

  if (!host || !user || !pass) {
    console.log(
      `📧 [Email Simulado] OTP para ${fullPhone} (${email}): [ ${code} ]`,
    );
    return true;
  }

  const transporter = emailTransporter;

  try {
    // Asuntos variados para email
    const subjects = [
      `Tu código de Switchear: ${code}`,
      `Switchear — Verifica tu cuenta`,
      `Código de acceso: ${code}`,
      `Verificación Switchear — ${code}`,
    ];
    const subject = subjects[Math.floor(Math.random() * subjects.length)];

    const res = await transporter.sendMail({
      from,
      to: email,
      subject,
      html: `
        <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:480px;margin:0 auto;background:#0f172a;border-radius:16px;padding:40px 32px;color:#e2e8f0;">
          <div style="text-align:center;margin-bottom:24px;">
            <h1 style="color:#10b981;font-size:28px;margin:0;">Switchear</h1>
            <p style="color:#94a3b8;font-size:13px;margin-top:4px;text-transform:uppercase;letter-spacing:2px;">Verificación de cuenta</p>
          </div>
          <p style="font-size:15px;line-height:1.6;color:#cbd5e1;">
            Hola, tu código de verificación para el número <strong style="color:#10b981;">${fullPhone}</strong> es:
          </p>
          <div style="text-align:center;margin:28px 0;">
            <span style="display:inline-block;background:linear-gradient(135deg,#10b981,#06b6d4);color:white;font-size:36px;font-weight:800;letter-spacing:12px;padding:16px 32px;border-radius:12px;box-shadow:0 4px 20px rgba(16,185,129,0.3);">${code}</span>
          </div>
          <p style="font-size:13px;color:#94a3b8;text-align:center;">
            Este código expira en <strong>5 minutos</strong>. No lo compartas con nadie.
          </p>
          <hr style="border:none;border-top:1px solid #1e293b;margin:24px 0;">
          <p style="font-size:11px;color:#64748b;text-align:center;">
            Si no solicitaste este código, ignora este mensaje.<br/>
            © 2026 Switchear Inc.
          </p>
        </div>
      `,
    });

    console.log(
      `📧 [Email] OTP enviado a ${email} para ${fullPhone}: ${JSON.stringify(res)}`,
    );
    return true;
  } catch (error) {
    console.error(
      "❌ [Email] Error al enviar:",
      error?.message || error?.code || JSON.stringify(error) || error,
    );
    console.log(
      `📧 [Email Simulado] OTP para ${fullPhone} (${email}): [ ${code} ]`,
    );
    return false;
  }
}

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
   * Acepta `deliveryMethod` para elegir el canal: "whatsapp" | "telegram" | "email"
   * Si es "email", también requiere el campo `email`.
   */
  async sendOTP(req, res) {
    try {
      const { phoneNumber, countryCode, deliveryMethod, email } = req.body;

      if (!phoneNumber || !countryCode) {
        return res.status(400).json({
          success: false,
          message: "phoneNumber y countryCode son requeridos",
        });
      }

      // Email es el método por defecto (más seguro que WhatsApp para OTP)
      const method = deliveryMethod || "email";

      // Validar email si el método es correo
      if (method === "email" && !email) {
        return res.status(400).json({
          success: false,
          message: "El correo electrónico es requerido para envío por email",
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

      // Rate limit: máximo 3 solicitudes por número cada 10 minutos
      const limit = checkSendLimit(fullPhone);
      if (!limit.allowed) {
        return res.status(429).json({
          success: false,
          message: `Has solicitado demasiados códigos. Vuelve a intentar en ${formatWaitTime(limit.retryAfterMs)}.`,
          retryAfterMs: limit.retryAfterMs,
        });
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
        case "email":
          sent = await sendOTPByEmail(email, code, fullPhone);
          break;
        case "whatsapp":
        default:
          // Pasar el teléfono del usuario para tracking de estado
          sent = await sendOTPByWhatsApp(code, fullPhone, req.user?.phone);
          break;
      }

      // Si el envío realmente falló, devolver error para que el front no avance
      if (!sent) {
        return res.status(500).json({
          success: false,
          message:
            "No se pudo enviar el código de verificación. Intenta de nuevo más tarde.",
        });
      }

      // Siempre imprimir en consola como respaldo
      console.log(`\n📱 OTP para ${fullPhone}: [ ${code} ] (via ${method})\n`);

      const methodLabels = {
        whatsapp: "WhatsApp",
        telegram: "Telegram",
        email: "correo electrónico",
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
      const otpData = JSON.parse(user.otp_code);

      // Bloqueado por demasiados intentos fallidos
      if (otpData.blocked) {
        const waitMs = getSendLimitRemaining(fullPhone);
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
          m.text AS last_message,
          m.type AS last_message_type,
          m.created_at AS last_message_time,
          m.sender_phone AS last_message_sender,
          m.is_read AS last_message_read,
          m.id AS last_message_id,
          COALESCE(unread.cnt, 0) AS unread_count
        FROM Users u
        LEFT JOIN Contacts c ON c.user_phone = ? AND c.contact_phone = u.phone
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
          name: cleanPhone === currentUserPhone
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

  /**
   * GET /api/notification-settings
   * Devuelve la configuración de notificaciones del usuario por workspace.
   */
  async getNotificationSettings(req, res) {
    try {
      const { phone } = req.user;
      const [rows] = await pool.execute(
        `SELECT workspace, enabled, days, start_time, end_time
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
      const { workspace, enabled, days, startTime, endTime } = req.body;

      if (!workspace) {
        return res
          .status(400)
          .json({ success: false, message: "El workspace es requerido." });
      }

      const validWorkspaces = ["personal", "work", "family"];
      const ws = validWorkspaces.includes(workspace) ? workspace : "personal";
      const dayList = Array.isArray(days)
        ? days
        : String(days || "")
            .split(",")
            .filter(Boolean);
      const normalizedDays = Array.from(
        new Set(dayList.map((d) => String(d).trim().toLowerCase())),
      ).join(",");
      const validStartTime =
        typeof startTime === "string" && startTime.length === 5
          ? startTime
          : "08:00";
      const validEndTime =
        typeof endTime === "string" && endTime.length === 5 ? endTime : "22:00";
      const isEnabled = enabled === false ? 0 : 1;

      await pool.execute(
        `INSERT INTO NotificationSettings (user_phone, workspace, enabled, days, start_time, end_time)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), days = VALUES(days), start_time = VALUES(start_time), end_time = VALUES(end_time)`,
        [phone, ws, isEnabled, normalizedDays, validStartTime, validEndTime],
      );

      return res.status(200).json({
        success: true,
        notificationSettings: {
          [ws]: {
            enabled: Boolean(isEnabled),
            days: normalizedDays ? normalizedDays.split(",") : [],
            startTime: validStartTime,
            endTime: validEndTime,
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
