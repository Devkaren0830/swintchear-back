import dotenv from "dotenv";
import pool from "../libs/db.js";
import Utils_DB from "../utils/utils_db.js";
import { generateToken } from "../libs/jwt.js";

dotenv.config();

/** Genera un OTP de 6 dígitos */
function generateOTP() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

/**
 * Service to handle WhatsApp OTP authentication.
 */
class WhatsAppService {
  _db = new Utils_DB(pool);

  /**
   * POST /api/send-otp
   * Registra o actualiza el usuario con un nuevo OTP y lo imprime en consola.
   */
  async sendOTP(req, res) {
    try {
      const { phoneNumber, countryCode } = req.body;

      if (!phoneNumber || !countryCode) {
        return res.status(400).json({
          success: false,
          message: "phoneNumber y countryCode son requeridos",
        });
      }

      const fullPhone = `${countryCode}${phoneNumber}`;
      const code = generateOTP();
      const otpData = JSON.stringify({
        code,
        exp: Date.now() + 1000 * 60 * 5, // expira en 5 minutos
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

      // Proveedor "console" — imprime el código en terminal
      console.log(`\n📱 OTP para ${fullPhone}: [ ${code} ]\n`);

      return res.status(200).json({
        success: true,
        message: "Código enviado correctamente",
      });
    } catch (error) {
      console.error("sendOTP error:", error);
      return res.status(500).json({
        success: false,
        message: "Error al enviar el código OTP",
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

      // Verificar expiración
      if (Date.now() > otpData.exp) {
        return res.status(400).json({
          success: false,
          message: "El código ha expirado. Solicita uno nuevo.",
        });
      }

      // Verificar código
      if (String(otpData.code) !== String(code)) {
        return res.status(400).json({
          success: false,
          message: "Código incorrecto",
        });
      }

      // Activar cuenta y limpiar OTP usado
      await this._db.update(
        "Users",
        { account_status: "active" },
        { phone: fullPhone },
      );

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
          m.created_at AS last_message_time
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
        WHERE c.id IS NOT NULL OR last_msg_ids.contact_phone IS NOT NULL
      `;
      const [rows] = await pool.execute(query, [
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
      const cleanPhone = phone.replace(/[\s\-\(\)]/g, "");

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
          name:
            cleanPhone === currentUserPhone
              ? `${displayName} (Tú)`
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
      return res
        .status(500)
        .json({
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
      return res
        .status(500)
        .json({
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
      return res
        .status(500)
        .json({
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
      return res
        .status(500)
        .json({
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
      return res
        .status(500)
        .json({
          success: false,
          message: "Error al eliminar respuesta rápida.",
        });
    }
  }
}

export default WhatsAppService;
