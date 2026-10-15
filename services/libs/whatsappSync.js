import pool from "./db.js";

export const normalizeWhatsAppTimestamp = (value) => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  const numericValue =
    value !== null &&
    typeof value === "object" &&
    typeof value.toNumber === "function"
      ? value.toNumber()
      : ["number", "string", "bigint"].includes(typeof value)
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numericValue) || numericValue <= 0) return null;

  const milliseconds = numericValue < 1e12 ? numericValue * 1000 : numericValue;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * Servicio para sincronizar mensajes y contactos de WhatsApp con Switchear.
 * Cuando se recibe un mensaje de WhatsApp, se guarda automáticamente:
 * 1. El mensaje en la tabla Messages
 * 2. El contacto (si no existe) en la tabla Users
 * 3. La relación en la tabla Contacts (opcional)
 */

/**
 * Guarda un mensaje recibido de WhatsApp en la base de datos.
 * @param {Object} messageData - Datos del mensaje de WhatsApp
 * @param {string} messageData.remoteJid - JID del otro extremo (ej: 5491112345678@s.whatsapp.net)
 * @param {string} [messageData.senderPhone] - Remitente en E.164. Si no viene,
 *   se deriva del JID (comportamiento antiguo: el emisor era siempre el JID).
 * @param {string} [messageData.receiverPhone] - Destinatario en E.164. Si no
 *   viene, se usa `userPhone`.
 * @param {string} messageData.message - Texto del mensaje
 * @param {string} messageData.messageId - ID del mensaje de WhatsApp
 * @param {number|Date} messageData.timestamp - Timestamp Unix en segundos o instante
 * @param {string} messageData.type - Tipo de mensaje (text, image, video, audio, etc.)
 * @param {Object} messageData.mediaData - Datos multimedia si aplica
 * @param {string} userPhone - Número del usuario propietario de la cuenta WhatsApp
 * @returns {Promise<Object>} Resultado del guardado
 */
export async function saveWhatsAppMessage(messageData, userPhone) {
  try {
    const { remoteJid, message, messageId, timestamp, type, mediaData } =
      messageData;

    // Extraer número de teléfono del JID (E.164 con "+")
    const senderPhone = toE164(messageData.senderPhone || remoteJid);
    const receiverPhone = toE164(messageData.receiverPhone || userPhone);

    if (!senderPhone || !receiverPhone) {
      console.log(
        `⚠️ [WhatsApp Sync] No se pudo determinar remitente/destinatario: ${remoteJid}`,
      );
      return { success: false, reason: "invalid_jid" };
    }

    // Verificar si el mensaje ya existe (evitar duplicados)
    const [existing] = await pool.execute(
      `SELECT id FROM Messages
       WHERE sender_phone = ?
         AND (client_message_id = ? OR whatsapp_message_id = ?)
       LIMIT 1`,
      [senderPhone, messageId, messageId],
    );

    if (existing.length > 0) {
      console.log(`ℹ️ [WhatsApp Sync] Mensaje ya existe: ${messageId}`);
      return { success: true, reason: "duplicate", id: existing[0].id };
    }

    // Preparar datos del mensaje
    const messageText = message || "";
    const messageType = type || "text";
    const createdAt = normalizeWhatsAppTimestamp(timestamp);
    if (!createdAt) {
      console.error(
        `❌ [WhatsApp Sync] Timestamp inválido para el mensaje ${messageId}`,
      );
      return { success: false, reason: "invalid_timestamp" };
    }

    // Manejar multimedia
    let audio = null;
    let images = null;
    let videos = null;
    let files = null;

    if (mediaData) {
      if (type === "audio") {
        audio = mediaData.url || mediaData.mimetype;
      } else if (type === "image") {
        images = JSON.stringify([mediaData.url || mediaData.mimetype]);
      } else if (type === "video") {
        videos = JSON.stringify([mediaData.url || mediaData.mimetype]);
      } else {
        files = JSON.stringify([mediaData]);
      }
    }

    // Las sesiones personal y central pueden sincronizar el mismo ID del proveedor.
    const [result] = await pool.execute(
      `INSERT INTO Messages 
       (sender_phone, receiver_phone, text, type, audio, images, videos, files, client_message_id, whatsapp_message_id, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
      [
        senderPhone,
        receiverPhone,
        messageText,
        messageType,
        audio,
        images,
        videos,
        files,
        messageId,
        messageId,
        createdAt,
      ],
    );

    if (result.affectedRows === 0) {
      console.log(
        `ℹ️ [WhatsApp Sync] Mensaje duplicado (índice): ${messageId}`,
      );
      return { success: true, reason: "duplicate", id: result.insertId };
    }

    console.log(
      `✅ [WhatsApp Sync] Mensaje guardado: ${senderPhone} → ${receiverPhone} (ID: ${result.insertId})`,
    );

    return {
      success: true,
      id: result.insertId,
      senderPhone,
      receiverPhone,
      message: messageText,
      type: messageType,
      timestamp: createdAt,
      createdAt: createdAt.toISOString(),
    };
  } catch (error) {
    console.error("❌ [WhatsApp Sync] Error guardando mensaje:", error.message);
    return { success: false, reason: "database_error", error: error.message };
  }
}

/**
 * Guarda o actualiza un contacto cuando se recibe un mensaje de WhatsApp.
 * @param {string} phone - Número de teléfono del contacto
 * @param {string} name - Nombre del contacto (opcional)
 * @param {string} userPhone - Número del usuario propietario
 * @returns {Promise<Object>} Resultado del guardado
 */
export async function saveWhatsAppContact(phone, name = null, userPhone) {
  try {
    // E.164 con "+": Users.phone / Contacts.user_phone guardan "+57…"
    const contactPhone = toE164(phone);
    if (!contactPhone) {
      return { success: false, error: "invalid_phone" };
    }
    const ownerPhone = toE164(userPhone);

    const upsertUser = async (userE164, userName) => {
      const [existingUser] = await pool.execute(
        "SELECT id, name FROM Users WHERE phone = ?",
        [userE164],
      );

      if (existingUser.length === 0) {
        await pool.execute(
          `INSERT INTO Users (phone, name, account_status, otp_code)
           VALUES (?, ?, 'active', '{}')`,
          [userE164, userName || null],
        );
        console.log(
          `👤 [WhatsApp Sync] Nuevo usuario creado: ${userE164} (${userName || "Sin nombre"})`,
        );
      } else if (userName && !existingUser[0].name) {
        await pool.execute("UPDATE Users SET name = ? WHERE phone = ?", [
          userName,
          userE164,
        ]);
      }
    };

    // 1. Asegurar la fila del contacto (Users.phone UNIQUE, formato E.164)
    await upsertUser(contactPhone, name);

    // 2. Asegurar la fila del dueño de la sesión. `getContacts` hace
    //    `FROM Users u … WHERE c.id IS NOT NULL OR last_msg_ids…`, así que sin
    //    esta fila la conversación nunca aparece en la lista pese a existir en
    //    Messages.
    if (ownerPhone && ownerPhone !== contactPhone) {
      await upsertUser(ownerPhone, null);
    }

    // 3. Guardar relación en Contacts (si no existe) — siempre E.164
    const [existingContact] = await pool.execute(
      "SELECT id FROM Contacts WHERE user_phone = ? AND contact_phone = ?",
      [ownerPhone || contactPhone, contactPhone],
    );

    if (existingContact.length === 0) {
      await pool.execute(
        `INSERT INTO Contacts (user_phone, contact_phone, contact_name, workspace)
         VALUES (?, ?, ?, 'personal')`,
        [ownerPhone || contactPhone, contactPhone, name || contactPhone],
      );
      console.log(
        `📇 [WhatsApp Sync] Contacto guardado: ${contactPhone} para ${ownerPhone || contactPhone}`,
      );
    } else if (name) {
      // Actualizar nombre del contacto si cambió
      await pool.execute(
        "UPDATE Contacts SET contact_name = ? WHERE user_phone = ? AND contact_phone = ?",
        [name, ownerPhone || contactPhone, contactPhone],
      );
    }

    return { success: true, phone: contactPhone, name };
  } catch (error) {
    console.error(
      "❌ [WhatsApp Sync] Error guardando contacto:",
      error.message,
    );
    return { success: false, error: error.message };
  }
}

/**
 * Marca mensajes como leídos cuando se leen en WhatsApp.
 * @param {string} remoteJid - JID del chat
 * @param {string} userPhone - Número del usuario
 * @param {number} lastMessageTimestamp - Timestamp del último mensaje leído
 * @returns {Promise<Object>} Resultado de la actualización
 */
export async function markMessagesAsRead(
  remoteJid,
  userPhone,
  lastMessageTimestamp,
) {
  try {
    const senderPhone = extractPhoneFromJid(remoteJid);

    if (!senderPhone) {
      return { success: false, reason: "invalid_jid" };
    }

    // Marcar mensajes como leídos hasta el timestamp especificado
    const [result] = await pool.execute(
      `UPDATE Messages 
       SET is_read = 1 
       WHERE sender_phone = ? 
         AND receiver_phone = ? 
         AND is_read = 0
         AND created_at <= FROM_UNIXTIME(?)`,
      [senderPhone, userPhone, lastMessageTimestamp],
    );

    if (result.affectedRows > 0) {
      console.log(
        `👁️ [WhatsApp Sync] ${result.affectedRows} mensajes marcados como leídos: ${senderPhone} → ${userPhone}`,
      );
    }

    return { success: true, markedCount: result.affectedRows };
  } catch (error) {
    console.error(
      "❌ [WhatsApp Sync] Error marcando mensajes como leídos:",
      error.message,
    );
    return { success: false, error: error.message };
  }
}

/**
 * Marca mensajes como leídos desde Switchear y notifica a WhatsApp.
 * Esta función se usa cuando el usuario lee mensajes en la interfaz de Switchear.
 * @param {string} senderPhone - Número del remitente
 * @param {string} userPhone - Número del usuario
 * @param {Array<number>} messageIds - IDs de los mensajes a marcar como leídos
 * @returns {Promise<Object>} Resultado de la actualización
 */
export async function markMessagesAsReadFromSwitchear(
  senderPhone,
  userPhone,
  messageIds,
) {
  try {
    if (!messageIds || !Array.isArray(messageIds) || messageIds.length === 0) {
      return { success: false, reason: "no_message_ids" };
    }

    // Marcar mensajes como leídos en la base de datos
    const placeholders = messageIds.map(() => "?").join(",");
    const [result] = await pool.execute(
      `UPDATE Messages 
       SET is_read = 1 
       WHERE id IN (${placeholders}) 
         AND sender_phone = ? 
         AND receiver_phone = ?
         AND is_read = 0`,
      [...messageIds, senderPhone, userPhone],
    );

    if (result.affectedRows > 0) {
      console.log(
        `👁️ [WhatsApp Sync] ${result.affectedRows} mensajes marcados como leídos desde Switchear`,
      );

      // Notificar a WhatsApp para sincronizar el estado de lectura
      try {
        const {
          default: { getSock },
        } = await import("./whatsapp.js");
        const sock = getSock();

        if (sock && senderPhone) {
          // Enviar notificación de lectura a WhatsApp
          // Los JIDs no admiten "+": hay que mandar solo dígitos.
          const jid = `${String(senderPhone).replace(/[^0-9]/g, "")}@s.whatsapp.net`;
          await sock.sendReadReceipt(
            jid,
            messageIds.map((id) => String(id)),
          );
          console.log(
            `📤 [WhatsApp Sync] Notificación de lectura enviada a WhatsApp para ${senderPhone}`,
          );
        }
      } catch (whatsappError) {
        console.log(
          `ℹ️ [WhatsApp Sync] No se pudo notificar a WhatsApp: ${whatsappError.message}`,
        );
      }
    }

    return { success: true, markedCount: result.affectedRows };
  } catch (error) {
    console.error(
      "❌ [WhatsApp Sync] Error marcando mensajes como leídos desde Switchear:",
      error.message,
    );
    return { success: false, error: error.message };
  }
}

/**
 * Obtiene mensajes no leídos de un usuario específico.
 * @param {string} userPhone - Número del usuario
 * @returns {Promise<Array>} Lista de mensajes no leídos
 */
export async function getUnreadMessages(userPhone) {
  try {
    const [messages] = await pool.execute(
      `SELECT m.*, u.name as sender_name
       FROM Messages m
       LEFT JOIN Users u ON m.sender_phone = u.phone
       WHERE m.receiver_phone = ? AND m.is_read = 0
       ORDER BY m.created_at ASC`,
      [userPhone],
    );

    return messages;
  } catch (error) {
    console.error(
      "❌ [WhatsApp Sync] Error obteniendo mensajes no leídos:",
      error.message,
    );
    return [];
  }
}

/**
 * Convierte cualquier variante de número/llavete a E.164 con "+".
 * Devuelve null si no hay dígitos o si el valor es un LID (identificador
 * interno de WhatsApp, que no es un teléfono real).
 * @param {string} value - Ej: "573171391812:10@s.whatsapp.net", "573171391812"
 * @returns {string|null}
 */
export function toE164(value) {
  if (typeof value !== "string" || !value) return null;
  if (
    value.includes("@g.us") ||
    value.includes("@lid") ||
    value.includes("broadcast")
  ) {
    return null;
  }
  const base = value.split("@")[0].split(":")[0];
  const digits = base.replace(/[^0-9]/g, "");
  if (!digits) return null;
  return `+${digits}`;
}

/**
 * Extrae el número de teléfono de un JID de WhatsApp en formato E.164.
 * El formato debe coincidir con Users.phone / socket.phone, que guardan "+57…",
 * o las filas que se inserten no casarán en load_history / getContacts.
 * @param {string} jid - JID completo (ej: 5491112345678@s.whatsapp.net)
 * @returns {string|null} Número E.164 o null
 */
function extractPhoneFromJid(jid) {
  return toE164(jid);
}

/**
 * Calcula la dirección real de un mensaje a partir de `key.fromMe`.
 * `fromMe` solo indica quién lo envió EN ESTA sesión: un mensaje saliente de la
 * sesión central hacia otro número NO es un mensaje yo-a-yo.
 * @param {boolean} fromMe - ¿Lo envió la sesión que lo está procesando?
 * @param {string} ownerPhone - Número dueño de la sesión
 * @param {string} otherPhone - Número del otro extremo
 * @returns {{isSelf:boolean, senderPhone:string|null, receiverPhone:string|null}|null}
 */
export function resolveMessageDirection(fromMe, ownerPhone, otherPhone) {
  const owner = toE164(ownerPhone);
  const other = toE164(otherPhone);
  if (!owner || !other) return null;
  if (owner === other) {
    return { isSelf: true, senderPhone: owner, receiverPhone: owner };
  }
  return {
    isSelf: false,
    senderPhone: fromMe ? owner : other,
    receiverPhone: fromMe ? other : owner,
  };
}

/**
 * Obtiene el nombre de un contacto desde WhatsApp.
 * @param {Object} sock - Instancia de socket de WhatsApp
 * @param {string} jid - JID del contacto
 * @returns {Promise<string|null>} Nombre del contacto
 */
export async function getContactNameFromWhatsApp(sock, jid) {
  try {
    if (!sock) return null;

    // Intentar obtener nombre del contacto
    const contact = await sock.onWhatsApp(jid);
    if (contact?.exists) {
      // El nombre podría estar en pushName o en contact info
      return contact.pushName || contact.name || null;
    }

    return null;
  } catch (error) {
    console.log(`ℹ️ [WhatsApp Sync] No se pudo obtener nombre para ${jid}`);
    return null;
  }
}

/**
 * Procesa un mensaje recibido de WhatsApp y lo guarda en la base de datos.
 * Esta función se llama desde el evento messages.upsert.
 * @param {Object} message - Mensaje de WhatsApp (Baileys)
 * @param {Object} sock - Instancia de socket
 * @param {string} userPhone - Número del usuario propietario
 * @returns {Promise<Object>} Resultado del procesamiento
 */
export async function processIncomingWhatsAppMessage(message, sock, userPhone) {
  try {
    const { key, message: msgContent, messageTimestamp, pushName } = message;

    // Diagnóstico: ver siempre qué trae el mensaje antes de cualquier filtro
    console.log("📩 [WhatsApp Sync] Mensaje entrante:", {
      remoteJid: key.remoteJid,
      fromMe: key.fromMe,
      participant: key.participant,
      pushName,
      userPhone,
    });

    // Ignorar mensajes de grupo
    if (key.remoteJid?.endsWith("@g.us")) {
      console.log("ℹ️ [WhatsApp Sync] Descartado: mensaje de grupo");
      return { success: false, reason: "group_message" };
    }

    const remoteJid = key.remoteJid;
    const messageId = key.id;
    const createdAt =
      messageTimestamp == null
        ? new Date()
        : normalizeWhatsAppTimestamp(messageTimestamp);
    if (!createdAt) {
      console.error(
        `❌ [WhatsApp Sync] Timestamp inválido para el mensaje ${messageId}`,
      );
      return { success: false, reason: "invalid_timestamp" };
    }

    // `key.fromMe` solo indica quién lo envió EN ESTA sesión. La sesión central
    // envía a otros números, así que un fromMe NO es un mensaje yo-a-yo: hay que
    // comparar el número real del otro extremo con el de la sesión para saber
    // quién es el remitente y quién el destinatario.
    const direction = resolveMessageDirection(
      Boolean(key.fromMe),
      userPhone,
      remoteJid,
    );

    if (!direction) {
      console.log(
        `ℹ️ [WhatsApp Sync] Descartado: número real sin resolver (JID: ${remoteJid})`,
      );
      return { success: false, reason: "unresolved_jid" };
    }

    if (direction.isSelf) {
      console.log(
        `ℹ️ [WhatsApp Sync] Mensaje yo-a-yo en ${direction.senderPhone} (se conserva)`,
      );
    }

    // Extraer contenido del mensaje
    let messageText = "";
    let messageType = "text";
    let mediaData = null;

    if (msgContent) {
      // Mensaje de texto
      if (msgContent.conversation) {
        messageText = msgContent.conversation;
        messageType = "text";
      } else if (msgContent.extendedTextMessage) {
        messageText = msgContent.extendedTextMessage.text || "";
        messageType = "text";
      } else if (msgContent.imageMessage) {
        messageText = msgContent.imageMessage.caption || "";
        messageType = "image";
        mediaData = {
          url: msgContent.imageMessage.url,
          mimetype: msgContent.imageMessage.mimetype,
          caption: msgContent.imageMessage.caption,
        };
      } else if (msgContent.videoMessage) {
        messageText = msgContent.videoMessage.caption || "";
        messageType = "video";
        mediaData = {
          url: msgContent.videoMessage.url,
          mimetype: msgContent.videoMessage.mimetype,
          caption: msgContent.videoMessage.caption,
        };
      } else if (msgContent.audioMessage) {
        messageText = "[Mensaje de voz]";
        messageType = "audio";
        mediaData = {
          url: msgContent.audioMessage.url,
          mimetype: msgContent.audioMessage.mimetype,
          duration: msgContent.audioMessage.seconds,
        };
      } else if (msgContent.documentMessage) {
        messageText = msgContent.documentMessage.fileName || "Documento";
        messageType = "document";
        mediaData = {
          url: msgContent.documentMessage.url,
          mimetype: msgContent.documentMessage.mimetype,
          fileName: msgContent.documentMessage.fileName,
        };
      }
    }

    // Extraer nombre del contacto. En mensajes salientes `pushName` es el NOMBRE
    // PROPIO del que envía: usarlo como nombre del contacto sobrescribiría la
    // agenda con el nombre equivocado, así que solo sirve para los entrantes.
    const contactName = key.fromMe
      ? await getContactNameFromWhatsApp(sock, remoteJid)
      : pushName || (await getContactNameFromWhatsApp(sock, remoteJid));

    // 1. Guardar contacto automáticamente (E.164, y alta también del dueño)
    let saveContact = true;
    const phone =
      direction.receiverPhone === toE164(userPhone)
        ? direction.senderPhone
        : direction.receiverPhone;
    if (phone) {
      saveContact = await saveWhatsAppContact(phone, contactName, userPhone);
    }

    // 2. Guardar mensaje con la dirección real (importa en mensajes salientes)
    const messageData = {
      remoteJid,
      senderPhone: direction.senderPhone,
      receiverPhone: direction.receiverPhone,
      message: messageText,
      messageId,
      timestamp: createdAt,
      type: messageType,
      mediaData,
    };

    const result = await saveWhatsAppMessage(messageData, userPhone);

    // 3. Notificar al destinatario a través de Socket.io. Se emite a la sala
    //    del NÚMERO E.164 del destinatario: `handleReceiveMessage` del frontend
    //    usa `msg.senderPhone` como clave de la conversación, por lo que llegar
    //    al destinatario hace que el chat se abra/actualice solo.
    if (result.success && result.reason !== "duplicate" && global.io) {
      global.io.to(result.receiverPhone).emit("receive_message", {
        id: result.id,
        senderPhone: result.senderPhone,
        receiverPhone: result.receiverPhone,
        text: result.message,
        type: result.type,
        audio: null,
        images: null,
        videos: null,
        files: null,
        whatsappMessageId: messageId,
        isRead: false,
        replyToId: null,
        clientMessageId: messageId,
        time: createdAt.toLocaleTimeString("es-CO", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "America/Bogota",
        }),
        createdAt: result.createdAt,
        contactName,
      });
    }

    return result;
  } catch (error) {
    console.error(
      "❌ [WhatsApp Sync] Error procesando mensaje:",
      error.message,
    );
    return { success: false, error: error.message };
  }
}
