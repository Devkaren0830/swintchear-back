import pool from "../libs/db.js";
import { uploadImages, uploadAudio, uploadFile } from "../utils/cloudinaryUpload.js";
import { decodeToken } from "../libs/jwt.js";
import {
  normalizePhoneNumber,
  sendUserWhatsAppMessage,
  getUserWhatsAppStatus,
  setUserWhatsAppDeliveryProcessor,
} from "../libs/userWhatsAppManager.js";

const whatsappDeliveryQueues = new Map();

const parseMessageJson = (value, fieldName) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new Error(`No se pudieron leer las ${fieldName} guardadas: ${error.message}`);
  }
};

const processPendingWhatsAppMessages = async (userId, io) => {
  const [rows] = await pool.execute(
    `SELECT m.id, m.sender_phone, m.receiver_phone, m.text, m.type, m.audio, m.files, m.images
     FROM Messages m
     JOIN Users u ON u.phone = m.sender_phone
     WHERE u.id = ? AND m.whatsapp_delivery_status = 'pending'
     ORDER BY m.created_at ASC, m.id ASC
     LIMIT 50`,
    [userId],
  );

  if (rows.length > 0) {
    console.log(`📤 [Cola WhatsApp] user=${userId}: ${rows.length} mensaje(s) pendiente(s)`);
  }

  for (const message of rows) {
    const [claim] = await pool.execute(
      `UPDATE Messages
       SET whatsapp_delivery_status = 'sending', whatsapp_delivery_error = NULL
       WHERE id = ? AND whatsapp_delivery_status = 'pending'`,
      [message.id],
    );
    if (claim.affectedRows !== 1) continue;

    const emitStatus = (status, error = null) => {
      io.to(`user:${userId}`).emit("whatsapp_delivery_status", {
        messageId: message.id,
        receiverPhone: message.receiver_phone,
        status,
        error,
      });
    };
    emitStatus("sending");

    try {
      const result = await sendUserWhatsAppMessage(
        userId,
        message.receiver_phone,
        {
          type: message.type,
          text: message.text,
          audio: message.audio,
          files: parseMessageJson(message.files, "archivos"),
          images: parseMessageJson(message.images, "imágenes"),
        },
        message.sender_phone,
      );
      const whatsappMessageId = result?.key?.id;
      await pool.execute(
        `UPDATE Messages
         SET whatsapp_delivery_status = 'sent',
             whatsapp_delivery_error = NULL,
             whatsapp_delivered_at = CURRENT_TIMESTAMP,
             whatsapp_message_id = ?
         WHERE id = ? AND whatsapp_delivery_status = 'sending'`,
        [whatsappMessageId || null, message.id],
      );
      emitStatus("sent");
    } catch (error) {
      // Sin WhatsApp conectado el mensaje ya no se reintenta: queda como "not_connected".
      const isNotReady = error.code === "WHATSAPP_NOT_READY";
      const status = isNotReady ? "not_connected" : "failed";
      await pool.execute(
        `UPDATE Messages
         SET whatsapp_delivery_status = ?, whatsapp_delivery_error = ?
         WHERE id = ? AND whatsapp_delivery_status = 'sending'`,
        [status, error.message, message.id],
      );
      emitStatus(status, error.message);
      if (isNotReady) {
        console.log(`⏹️ [Cola WhatsApp] Mensaje ${message.id} no enviado (WhatsApp no conectado): ${error.message}`);
        continue;
      }
      console.error(
        `No se pudo entregar a WhatsApp el mensaje ${message.id}:`,
        error.message,
      );
    }
  }
};

const enqueuePendingWhatsAppMessages = (userId, io) => {
  const id = String(userId);
  const previous = whatsappDeliveryQueues.get(id) || Promise.resolve();
  const current = previous
    .catch((error) => {
      console.error(`Falló la cola WhatsApp (${id}):`, error.message);
    })
    .then(() => processPendingWhatsAppMessages(id, io));
  whatsappDeliveryQueues.set(id, current);
  return current.finally(() => {
    if (whatsappDeliveryQueues.get(id) === current) {
      whatsappDeliveryQueues.delete(id);
    }
  });
};

/**
 * Registra todos los eventos de Socket.io.
 * @param {import("socket.io").Server} io
 */
export function registerSocketEvents(io) {
  setUserWhatsAppDeliveryProcessor((userId) =>
    enqueuePendingWhatsAppMessages(userId, io),
  );
  const activeUsers = new Map();

  const isRecipientAwayWithChatOpen = (recipientPhone, senderPhone) => {
    const recipientSockets = activeUsers.get(recipientPhone);
    if (!recipientSockets) return false;

    return Array.from(recipientSockets).some((socketId) => {
      const recipientSocket = io.sockets.sockets.get(socketId);
      return (
        recipientSocket?.isAway === true &&
        recipientSocket.activeChatPhone === senderPhone
      );
    });
  };

  const broadcastStatus = (payload) => {
    io.emit("user_status", payload);
  };

  // Middleware de autenticación JWT para conexiones Socket.io
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token) {
      return next(new Error("Autenticación requerida"));
    }
    const payload = decodeToken(token);
    if (
      !payload
      || payload.role === "admin"
      || payload.id == null
      || !normalizePhoneNumber(payload.phone)
    ) {
      return next(new Error("Token inválido o expirado"));
    }
    socket.user = payload;
    next();
  });

  io.on("connection", (socket) => {
    console.log(`🔌 Socket conectado: ${socket.id}`);

    // ── El cliente se une a su sala personal (su número de teléfono) ──
    socket.on("join", async (phone) => {
      // Validar que el phone del token coincida con el phone que intenta unirse
      const authenticatedPhone = normalizePhoneNumber(socket.user.phone);
      const requestedPhone = normalizePhoneNumber(phone);
      if (!authenticatedPhone || !requestedPhone || authenticatedPhone !== requestedPhone) {
        socket.emit("error", { message: "No autorizado para esta sala" });
        return;
      }

      socket.phone = authenticatedPhone;
      socket.join(authenticatedPhone);
      if (socket.user.id != null) socket.join(`user:${socket.user.id}`);
      console.log(`📱 ${phone} se unió a su sala`);

      // Unirse automáticamente a todas las salas de sus grupos
      try {
        const [groups] = await pool.execute(
          "SELECT group_id FROM GroupMembers WHERE user_phone = ?",
          [authenticatedPhone],
        );
        for (const g of groups) {
          socket.join(`group:${g.group_id}`);
          console.log(`👥 ${authenticatedPhone} se unió a la sala del grupo ${g.group_id}`);
        }
      } catch (err) {
        console.error("Error al unirse a salas de grupos:", err.message);
      }

      const existingSockets = activeUsers.get(authenticatedPhone) ?? new Set();
      existingSockets.add(socket.id);
      activeUsers.set(authenticatedPhone, existingSockets);

      // Informar a TODOS cuáles usuarios están en línea (incluyendo al que acaba de conectar)
      io.emit("active_users", {
        online: Array.from(activeUsers.keys()),
      });

      // Si es la primera conexión del usuario, avisar al resto
      if (existingSockets.size === 1) {
        broadcastStatus({ phone: authenticatedPhone, status: "online", lastSeen: null });
      }
    });

    // ── Enviar mensaje ────────────────────────────────────────────────
    // Payload: { senderPhone, receiverPhone, text, type?, audio?, images?, videos? }
    socket.on(
      "send_message",
      async ({
        senderPhone: requestedSenderPhone,
        receiverPhone,
        text,
        type,
        audio,
        images,
        videos,
        files,
        replyToId,
        clientMessageId,
      }) => {
        const senderPhone = socket.phone || socket.user.phone;
        if (!senderPhone || !receiverPhone) return;
        if (requestedSenderPhone && requestedSenderPhone !== senderPhone) {
          socket.emit("message_error", { error: "Identidad no válida" });
          return;
        }
        let blockedContacts;
        try {
          [blockedContacts] = await pool.execute(
            `SELECT id
             FROM UserBlocks
             WHERE (blocker_user_id = ?
                    AND blocked_user_id = (SELECT id FROM Users WHERE phone = ?))
                OR (blocked_user_id = ?
                    AND blocker_user_id = (SELECT id FROM Users WHERE phone = ?))
             LIMIT 1`,
            [socket.user.id, receiverPhone, socket.user.id, receiverPhone],
          );
        } catch (error) {
          console.error("No se pudo verificar el bloqueo del contacto:", error);
          socket.emit("message_error", {
            error: "No se pudo enviar el mensaje. Intenta de nuevo.",
          });
          return;
        }
        if (blockedContacts.length > 0) {
          socket.emit("message_error", {
            error: "No puedes enviar mensajes a este contacto.",
          });
          return;
        }
        const validTypes = ["audio", "image", "video", "file"];
        const msgType = validTypes.includes(type) ? type : "text";
        const msgText = msgType === "text" ? (text ?? "").trim() : (text ?? "").trim();
        if (msgType === "text" && !msgText) return;

        let msgImages = images ?? null;
        let msgAudio = audio ?? null;
        const msgVideos = videos ?? null;
        let msgFiles = files ?? null;

        if (msgType === "image") {
          if (!Array.isArray(msgImages) || msgImages.length === 0) {
            socket.emit("message_error", {
              error: "Se requiere una imagen para enviar este mensaje",
            });
            return;
          }
          try {
            msgImages = await uploadImages(msgImages);
            if (!Array.isArray(msgImages) || msgImages.length === 0) {
              throw new Error("La carga no devolvió imágenes disponibles.");
            }
          } catch (error) {
            console.error("Error uploading images:", error.message);
            socket.emit("message_error", {
              error: "Error al subir las imágenes",
            });
            return;
          }
        }

        if (msgType === "audio" && !msgAudio) {
          socket.emit("message_error", {
            error: "El audio es requerido para mensajes de audio",
          });
          return;
        }

        if (msgType === "audio" && msgAudio) {
          try {
            msgAudio = await uploadAudio(audio);
          } catch (error) {
            console.error("Error uploading audio:", error.message);
            socket.emit("message_error", {
              error: "Error al subir el audio",
            });
            return;
          }
        }

        // Upload files to Cloudinary if needed
        if (msgType === "file" && msgFiles && Array.isArray(msgFiles)) {
          try {
            const uploaded = [];
            for (const f of msgFiles) {
              if (f.url) {
                uploaded.push(f);
              } else if (f.base64) {
                const url = await uploadFile(f.base64, f.name || "document");
                uploaded.push({ name: f.name, url, size: f.size, type: f.mimeType || f.type });
              }
            }
            msgFiles = uploaded;
          } catch (error) {
            console.error("Error uploading files:", error.message);
            socket.emit("message_error", { error: "Error al subir archivos" });
            return;
          }
        }

        try {
          const recipientHasAwayChatOpen = isRecipientAwayWithChatOpen(
            receiverPhone,
            senderPhone,
          );
          const shouldDeliverToWhatsApp =
            receiverPhone !== senderPhone
            && !recipientHasAwayChatOpen
            && (
              (msgType === "text" && msgText)
              || (msgType === "image" && msgImages?.length)
              || (msgType === "audio" && msgAudio)
              || (msgType === "file" && msgFiles?.length)
            );
          const senderWhatsAppConnected =
            getUserWhatsAppStatus(socket.user.id).status === "connected";
          const initialDeliveryStatus = !shouldDeliverToWhatsApp
            ? "not_required"
            : senderWhatsAppConnected
              ? "pending"
              : "not_connected";

          // 1. Guardar en la base de datos
          const normalizedClientMessageId = typeof clientMessageId === "string"
            && clientMessageId.length <= 100
            ? clientMessageId
            : null;
          const [result] = await pool.execute(
            `INSERT INTO Messages
              (sender_phone, receiver_phone, text, type, audio, files, reply_to_id, client_message_id, whatsapp_delivery_status, images)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
            [
              senderPhone,
              receiverPhone,
              msgText,
              msgType,
              msgAudio,
              msgFiles ? JSON.stringify(msgFiles) : null,
              replyToId || null,
              normalizedClientMessageId,
              initialDeliveryStatus,
              msgImages ? JSON.stringify(msgImages) : null,
            ],
          );
          const [deliveryRows] = await pool.execute(
            "SELECT whatsapp_delivery_status, whatsapp_delivery_error FROM Messages WHERE id = ?",
            [result.insertId],
          );
          const deliveryStatus = deliveryRows[0]?.whatsapp_delivery_status
            || initialDeliveryStatus;

          let message = {
            id: result.insertId,
            senderPhone,
            receiverPhone,
            text: msgText,
            type: msgType,
            audio: msgAudio ?? null,
            images: msgImages ?? null,
            videos: msgVideos ?? null,
            files: msgFiles ?? null,
            isRead: false,
            replyToId: replyToId || null,
            clientMessageId: normalizedClientMessageId,
            whatsappDeliveryStatus: deliveryStatus,
            whatsappDeliveryError: deliveryRows[0]?.whatsapp_delivery_error || null,
            time: new Date().toLocaleTimeString("es-CO", {
              hour: "2-digit",
              minute: "2-digit",
            }),
            createdAt: new Date().toISOString(),
          };

          if (shouldDeliverToWhatsApp && deliveryStatus === "pending") {
            try {
              await enqueuePendingWhatsAppMessages(socket.user.id, io);
            } catch (error) {
              console.error(
                `No se pudo procesar la cola WhatsApp (${socket.user.id}):`,
                error.message,
              );
              socket.emit("whatsapp_delivery_status", {
                messageId: result.insertId,
                receiverPhone,
                status: "pending",
                error: "No se pudo consultar el envío pendiente; se reintentará al reconectar WhatsApp.",
              });
            }
          } else if (recipientHasAwayChatOpen) {
            console.log(
              `📱 WhatsApp omitido: ${receiverPhone} está ausente con el chat de ${senderPhone} abierto`,
            );
          }

          const [updatedDeliveryRows] = await pool.execute(
            `SELECT whatsapp_delivery_status, whatsapp_delivery_error, whatsapp_message_id
             FROM Messages WHERE id = ?`,
            [result.insertId],
          );
          const updatedDelivery = updatedDeliveryRows[0];
          message = {
            ...message,
            whatsappDeliveryStatus:
              updatedDelivery?.whatsapp_delivery_status || message.whatsappDeliveryStatus,
            whatsappDeliveryError:
              updatedDelivery?.whatsapp_delivery_error || null,
            whatsappMessageId: updatedDelivery?.whatsapp_message_id || null,
          };

          // Emitir después de asociar el ID de WhatsApp permite deduplicar el eco
          // que la sesión del destinatario sincroniza en paralelo.
          if (receiverPhone !== senderPhone) {
            io.to(receiverPhone).emit("receive_message", message);
          }
          socket.emit("message_sent", message);

          const label =
            msgType === "audio"
              ? "🎤 audio"
              : msgType === "image"
                ? `🖼️ ${msgImages?.length ?? 1} imagen(es)`
                : msgType === "video"
                  ? `🎬 ${msgVideos?.length ?? 1} video(s)`
                  : `"${msgText}"`;
          console.log(`💬 ${senderPhone} → ${receiverPhone}: ${label}`);
        } catch (err) {
          console.error("❌ Error al guardar mensaje:", err.message);
          socket.emit("message_error", {
            error: "No se pudo guardar el mensaje",
          });
        }
      },
    );

    // ── Cargar historial de una conversación ──────────────────────────
    // Payload: { senderPhone, receiverPhone, offset?, limit? }
    socket.on(
      "load_history",
      async ({ senderPhone, receiverPhone, offset = 0, limit = 50 }) => {
      const authenticatedPhone = socket.phone || socket.user.phone;
      if (!authenticatedPhone || !receiverPhone || senderPhone !== authenticatedPhone) {
        socket.emit("history_error", {
          error: "No autorizado para cargar este historial",
        });
        return;
      }

        try {
          const safeLimit = Math.min(Math.max(1, limit), 100);
          const safeOffset = Math.max(0, offset);

          const [countResult] = await pool.execute(
            `SELECT COUNT(*) as total FROM Messages
           WHERE (
             (sender_phone = ? AND receiver_phone = ?)
              OR (sender_phone = ? AND receiver_phone = ?)
           )
             AND (text <> '' OR type <> 'text')`,
            [senderPhone, receiverPhone, receiverPhone, senderPhone],
          );
          const total = countResult[0].total;

          const [rows] = await pool.query(
            `SELECT * FROM Messages
           WHERE (
             (sender_phone = ? AND receiver_phone = ?)
              OR (sender_phone = ? AND receiver_phone = ?)
           )
             AND (text <> '' OR type <> 'text')
           ORDER BY created_at DESC, id DESC
           LIMIT ${safeLimit} OFFSET ${safeOffset}`,
            [senderPhone, receiverPhone, receiverPhone, senderPhone],
          );

          // Invertir para que estén en orden cronológico ascendente
          rows.reverse();

          const history = [];

          rows.forEach((element) => {
            // Parsear JSON de forma segura (evitar crash si hay datos corruptos)
            let images = element.images ?? null;
            let videos = element.videos ?? null;
            let files = element.files ?? null;

            if (typeof images === "string") {
              try {
                images = JSON.parse(images);
              } catch {
                images = null;
              }
            }
            if (typeof videos === "string") {
              try {
                videos = JSON.parse(videos);
              } catch {
                videos = null;
              }
            }
            if (typeof files === "string") {
              try {
                files = JSON.parse(files);
              } catch {
                files = null;
              }
            }

            history.push({
              id: element.id,
              senderPhone: element.sender_phone,
              receiverPhone: element.receiver_phone,
              text: element.text,
              type: element.type ?? "text",
              audio: element.audio ?? null,
              images,
              videos,
              files,
              isRead: element.is_read === 1,
              whatsappMessageId: element.whatsapp_message_id ?? null,
              whatsappDeliveryStatus: element.whatsapp_delivery_status ?? "not_required",
              whatsappDeliveryError: element.whatsapp_delivery_error ?? null,
              editedAt: element.edited_at ? new Date(element.edited_at).toISOString() : null,
              replyToId: element.reply_to_id ?? null,
              time: new Date(element.created_at).toLocaleTimeString("es-CO", {
                hour: "2-digit",
                minute: "2-digit",
              }),
              createdAt: new Date(element.created_at).toISOString(),
              from: element.sender_phone === senderPhone ? "me" : "them",
            });
          });

          socket.emit("history_loaded", {
            receiverPhone,
            history,
            total,
            offset: safeOffset,
            limit: safeLimit,
            hasMore: safeOffset + safeLimit < total,
          });
        } catch (err) {
          console.error("❌ Error al cargar historial:", err.message);
          socket.emit("history_error", { error: "Error al cargar historial" });
        }
      },
    );

    // ── Typing indicator ───────────────────────────────────────────
    socket.on("typing", ({ senderPhone, receiverPhone }) => {
      if (!senderPhone || !receiverPhone) return;
      io.to(receiverPhone).emit("typing", { senderPhone });
    });

    socket.on("stop_typing", ({ senderPhone, receiverPhone }) => {
      if (!senderPhone || !receiverPhone) return;
      io.to(receiverPhone).emit("stop_typing", { senderPhone });
    });

    // ── Editando indicador ───────────────────────────────────────────
    socket.on("typing_edit", ({ senderPhone, receiverPhone }) => {
      if (!senderPhone || !receiverPhone) return;
      io.to(receiverPhone).emit("typing_edit", { senderPhone });
    });

    socket.on("stop_typing_edit", ({ senderPhone, receiverPhone }) => {
      if (!senderPhone || !receiverPhone) return;
      io.to(receiverPhone).emit("stop_typing_edit", { senderPhone });
    });

    // ── Marcar mensajes como leídos ──────────────────────────────────
    socket.on("mark_as_read", async ({ messageIds, senderPhone }) => {
      if (!messageIds || !Array.isArray(messageIds) || messageIds.length === 0)
        return;

      try {
        const authenticatedPhone = socket.phone || socket.user.phone;
        if (!authenticatedPhone || !senderPhone || senderPhone === authenticatedPhone) return;
        const placeholders = messageIds.map(() => "?").join(",");
        const [result] = await pool.execute(
          `UPDATE Messages SET is_read = 1
           WHERE id IN (${placeholders})
             AND sender_phone = ?
             AND receiver_phone = ?`,
          [...messageIds, senderPhone, authenticatedPhone],
        );

        // Confirmar únicamente los mensajes que pertenecen a esta
        // conversación y que todavía estaban pendientes de lectura.
        if (result?.affectedRows === undefined || result.affectedRows > 0) {
          io.to(senderPhone).emit("messages_read", { messageIds });
          console.log(`✅ Mensajes marcados como leídos: ${messageIds.join(", ")}`);
        }
      } catch (err) {
        console.error("❌ Error al marcar mensajes como leídos:", err.message);
      }
    });

    // ── Obtener último estado del usuario ────────────────────────────
    socket.on("get_user_status", async ({ userPhone }) => {
      if (!userPhone) return;

      try {
        const [user] = await pool.execute(
          "SELECT phone, last_seen FROM Users WHERE phone = ?",
          [userPhone],
        );

        if (user && user.length > 0) {
          const isOnline = activeUsers.has(userPhone);
          const lastSeen = user[0].last_seen
            ? new Date(user[0].last_seen).toISOString()
            : null;

          // Responder con evento en vez de callback (functions no se serializan)
          socket.emit("user_status_response", {
            phone: userPhone,
            status: isOnline ? "online" : "offline",
            lastSeen,
          });
        }
      } catch (err) {
        console.error("❌ Error al obtener estado del usuario:", err.message);
      }
    });

    // ── Usuario se ausenta (cambia de pestaña, bloquea pantalla) ────
    socket.on("user_away", () => {
      const phone = socket.phone;
      if (!phone) return;

      socket.isAway = true;
      broadcastStatus({ phone, status: "away", lastSeen: null });
      console.log(`😴 ${phone} se ausentó`);
    });

    // ── Usuario vuelve (vuelve a la pestaña, desbloquea pantalla) ──
    socket.on("user_back", () => {
      const phone = socket.phone;
      if (!phone) return;

      socket.isAway = false;
      broadcastStatus({ phone, status: "online", lastSeen: null });
      console.log(`👁️ ${phone} volvió`);
    });

    // Mantener en el servidor la conversación que el usuario tiene abierta.
    socket.on("chat_open", ({ contactPhone }) => {
      if (!socket.phone) return;
      socket.activeChatPhone =
        typeof contactPhone === "string" && contactPhone !== socket.phone
          ? contactPhone
          : null;
    });

    socket.on("chat_closed", () => {
      socket.activeChatPhone = null;
    });

    // ── Unirse a sala de grupo ─────────────────────────────────────
    socket.on("join_group", async ({ groupId }) => {
      if (!socket.phone || !groupId) return;

      try {
        // Verificar que el usuario es miembro del grupo
        const [membership] = await pool.execute(
          "SELECT id FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
          [groupId, socket.phone],
        );

        if (membership.length === 0) {
          socket.emit("error", { message: "No eres miembro de este grupo." });
          return;
        }

        socket.join(`group:${groupId}`);
        console.log(
          `👥 ${socket.phone} se unió a la sala del grupo ${groupId}`,
        );
      } catch (err) {
        console.error("Error al unirse a grupo:", err.message);
      }
    });

    // ── Enviar mensaje a grupo ──────────────────────────────────────
    socket.on(
      "send_group_message",
      async ({ groupId, senderPhone, text, type, audio, images, videos, files, replyToId }) => {
        if (!groupId || !senderPhone) return;
        if (socket.phone !== senderPhone) return;

        const validTypes = ["audio", "image", "video", "file"];
        const msgType = validTypes.includes(type) ? type : "text";
        const msgText = (text ?? "").trim();
        if (msgType === "text" && !msgText) return;

        let msgImages = images ?? null;
        let msgAudio = audio ?? null;
        const msgVideos = videos ?? null;
        let msgFiles = files ?? null;

        if (msgType === "image" && msgImages) {
          try {
            msgImages = await uploadImages(images);
          } catch (error) {
            console.error("Error uploading group images:", error.message);
            socket.emit("message_error", {
              error: "Error al subir las imágenes",
            });
            return;
          }
        }

        if (msgType === "audio" && !msgAudio) {
          socket.emit("message_error", {
            error: "El audio es requerido para mensajes de audio",
          });
          return;
        }

        if (msgType === "audio" && msgAudio) {
          try {
            msgAudio = await uploadAudio(audio);
          } catch (error) {
            console.error("Error uploading group audio:", error.message);
            socket.emit("message_error", { error: "Error al subir el audio" });
            return;
          }
        }

        // Upload files to Cloudinary if needed
        if (msgType === "file" && msgFiles && Array.isArray(msgFiles)) {
          try {
            const uploaded = [];
            for (const f of msgFiles) {
              if (f.url) {
                uploaded.push(f);
              } else if (f.base64) {
                const url = await uploadFile(f.base64, f.name || "document");
                uploaded.push({ name: f.name, url, size: f.size, type: f.mimeType || f.type });
              }
            }
            msgFiles = uploaded;
          } catch (error) {
            console.error("Error uploading group files:", error.message);
            socket.emit("message_error", { error: "Error al subir archivos" });
            return;
          }
        }

        try {
          // Verificar que el usuario es miembro del grupo
          const [membership] = await pool.execute(
            "SELECT id FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
            [groupId, senderPhone],
          );

          if (membership.length === 0) {
            socket.emit("message_error", {
              error: "No eres miembro de este grupo.",
            });
            return;
          }

          // 1. Guardar en la base de datos
          const [result] = await pool.execute(
            "INSERT INTO GroupMessages (group_id, sender_phone, text, type, audio, images, videos, files, reply_to_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
              groupId,
              senderPhone,
              msgText,
              msgType,
              msgAudio,
              msgImages ? JSON.stringify(msgImages) : null,
              msgVideos ? JSON.stringify(msgVideos) : null,
              msgFiles ? JSON.stringify(msgFiles) : null,
              replyToId || null,
            ],
          );

          const message = {
            id: result.insertId,
            groupId,
            senderPhone,
            text: msgText,
            type: msgType,
            audio: msgAudio ?? null,
            images: msgImages ?? null,
            videos: msgVideos ?? null,
            files: msgFiles ?? null,
            replyToId: replyToId || null,
            time: new Date().toLocaleTimeString("es-CO", {
              hour: "2-digit",
              minute: "2-digit",
            }),
            createdAt: new Date().toISOString(),
          };

          // 2. Entregar a todos los miembros del grupo (excepto al remitente)
          const room = io.sockets.adapter.rooms.get(`group:${groupId}`);
          const socketsInRoom = room ? Array.from(room) : [];
          console.log(
            `💬 [Grupo ${groupId}] Sockets en sala: ${socketsInRoom.length}`,
            socketsInRoom,
          );
          io.to(`group:${groupId}`).emit("receive_group_message", message);
          console.log(
            `💬 [Grupo ${groupId}] Mensaje enviado a sala group:${groupId}`,
          );

          // 3. Confirmar al remitente
          socket.emit("group_message_sent", message);

          const label =
            msgType === "audio"
              ? "🎤 audio"
              : msgType === "image"
                ? `🖼️ ${msgImages?.length ?? 1} imagen(es)`
                : msgType === "video"
                  ? `🎬 ${msgVideos?.length ?? 1} video(s)`
                  : `"${msgText}"`;
          console.log(`💬 [Grupo ${groupId}] ${senderPhone}: ${label}`);
        } catch (err) {
          console.error("❌ Error al guardar mensaje de grupo:", err.message);
          socket.emit("message_error", {
            error: "No se pudo guardar el mensaje",
          });
        }
      },
    );

    // ── Cargar historial de un grupo ─────────────────────────────────
    socket.on(
      "load_group_history",
      async ({ groupId, offset = 0, limit = 50 }) => {
        if (!groupId) {
          socket.emit("history_error", { error: "groupId es requerido" });
          return;
        }

        try {
          // Verificar que el usuario es miembro
          const [membership] = await pool.execute(
            "SELECT id FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
            [groupId, socket.phone],
          );

          if (membership.length === 0) {
            socket.emit("history_error", {
              error: "No eres miembro de este grupo.",
            });
            return;
          }

          const safeLimit = Math.min(Math.max(1, limit), 100);
          const safeOffset = Math.max(0, offset);

          const [countResult] = await pool.execute(
            "SELECT COUNT(*) as total FROM GroupMessages WHERE group_id = ?",
            [groupId],
          );
          const total = countResult[0].total;

          const [rows] = await pool.query(
            `SELECT * FROM GroupMessages
           WHERE group_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ${safeLimit} OFFSET ${safeOffset}`,
            [groupId],
          );

          // Invertir para orden cronológico ascendente
          rows.reverse();

          const history = [];

          rows.forEach((element) => {
            let images = element.images ?? null;
            let videos = element.videos ?? null;
            let files = element.files ?? null;

            if (typeof images === "string") {
              try {
                images = JSON.parse(images);
              } catch {
                images = null;
              }
            }
            if (typeof videos === "string") {
              try {
                videos = JSON.parse(videos);
              } catch {
                videos = null;
              }
            }
            if (typeof files === "string") {
              try {
                files = JSON.parse(files);
              } catch {
                files = null;
              }
            }

            history.push({
              id: element.id,
              groupId: element.group_id,
              senderPhone: element.sender_phone,
              text: element.text,
              type: element.type ?? "text",
              audio: element.audio ?? null,
              images,
              videos,
              files,
              editedAt: element.edited_at ? new Date(element.edited_at).toISOString() : null,
              replyToId: element.reply_to_id ?? null,
              time: new Date(element.created_at).toLocaleTimeString("es-CO", {
                hour: "2-digit",
                minute: "2-digit",
              }),
              createdAt: new Date(element.created_at).toISOString(),
              from:
                element.sender_phone === socket.phone
                  ? "me"
                  : element.sender_phone,
            });
          });

          socket.emit("group_history_loaded", {
            groupId,
            history,
            total,
            offset: safeOffset,
            limit: safeLimit,
            hasMore: safeOffset + safeLimit < total,
          });
        } catch (err) {
          console.error("❌ Error al cargar historial de grupo:", err.message);
          socket.emit("history_error", { error: "Error al cargar historial" });
        }
      },
    );

    // ── Typing indicator en grupo ────────────────────────────────────
    socket.on("typing_group", ({ groupId, senderPhone }) => {
      if (!groupId || !senderPhone) return;
      // Enviar a todos en la sala del grupo excepto al remitente
      socket
        .to(`group:${groupId}`)
        .emit("typing_group", { groupId, senderPhone });
    });

    socket.on("stop_typing_group", ({ groupId, senderPhone }) => {
      if (!groupId || !senderPhone) return;
      socket
        .to(`group:${groupId}`)
        .emit("stop_typing_group", { groupId, senderPhone });
    });

    // ── Editando indicador en grupo ──────────────────────────────────
    socket.on("typing_edit_group", ({ groupId, senderPhone }) => {
      if (!groupId || !senderPhone) return;
      socket
        .to(`group:${groupId}`)
        .emit("typing_edit_group", { groupId, senderPhone });
    });

    socket.on("stop_typing_edit_group", ({ groupId, senderPhone }) => {
      if (!groupId || !senderPhone) return;
      socket
        .to(`group:${groupId}`)
        .emit("stop_typing_edit_group", { groupId, senderPhone });
    });

    // ── Editar mensaje ──────────────────────────────────────────────
    socket.on("edit_message", async ({ messageId, text, senderPhone: requestedSenderPhone, type }) => {
      const senderPhone = socket.phone || socket.user.phone;
      console.log(`📝 edit_message recibido: messageId=${messageId}, text=${text}, senderPhone=${senderPhone}, type=${type}`);
      if (!messageId || !text || !senderPhone) {
        console.log("❌ edit_message: faltan parámetros");
        return;
      }
      if (requestedSenderPhone && requestedSenderPhone !== senderPhone) {
        socket.emit("message_error", { error: "Identidad no válida" });
        return;
      }
      try {
        const table = type === "group" ? "GroupMessages" : "Messages";
        // Verificar límite de tiempo (15 minutos)
        const [rows] = await pool.execute(
          `SELECT created_at${type === "group" ? ", group_id" : ""} FROM ${table} WHERE id = ? AND sender_phone = ?`,
          [messageId, senderPhone],
        );
        if (rows.length === 0) {
          console.log("❌ edit_message: mensaje no encontrado o no es tuyo");
          socket.emit("message_error", { error: "Mensaje no encontrado" });
          return;
        }
        if (type === "group") {
          const [membership] = await pool.execute(
            "SELECT id FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
            [rows[0].group_id, senderPhone],
          );
          if (membership.length === 0) {
            socket.emit("message_error", { error: "Ya no perteneces a este grupo" });
            return;
          }
        }
        const createdAtStr = rows[0].created_at;
        const createdAt = new Date(createdAtStr);
        const now = new Date();
        console.log(`🕐 createdAt (raw): ${createdAtStr}, parsed: ${createdAt.toISOString()}, now: ${now.toISOString()}`);
        const diffMinutes = (now - createdAt) / 60000;
        console.log(`🕐 diffMinutes: ${diffMinutes.toFixed(2)}`);
        if (diffMinutes > 15) {
          console.log(`❌ edit_message: mensaje demasiado antiguo (${diffMinutes.toFixed(1)} min)`);
          socket.emit("message_error", { error: "Solo puedes editar mensajes de los últimos 15 minutos" });
          return;
        }
        const [result] = await pool.execute(
          `UPDATE ${table} SET text = ?, edited_at = NOW() WHERE id = ? AND sender_phone = ?`,
          [text, messageId, senderPhone],
        );
        console.log(`📝 UPDATE result: affectedRows=${result.affectedRows}`);
        if (type === "group") {
          const [rows] = await pool.execute(
            `SELECT gm.*, g.name as group_name FROM ${table} gm JOIN Groups g ON gm.group_id = g.id WHERE gm.id = ?`,
            [messageId],
          );
          if (rows.length > 0) {
            const msg = rows[0];
            console.log(`📝 Emitiendo message_edited a grupo:${msg.group_id}, messageId=${msg.id}, text=${msg.text}`);
            io.to(`group:${msg.group_id}`).emit("message_edited", {
              groupId: msg.group_id,
              messageId: msg.id,
              text: msg.text,
              editedAt: msg.edited_at,
            });
          }
        } else {
          const [rows] = await pool.execute(
            `SELECT * FROM ${table} WHERE id = ?`,
            [messageId],
          );
          if (rows.length > 0) {
            const msg = rows[0];
            console.log(`📝 Emitiendo message_edited a sender:${msg.sender_phone} y receiver:${msg.receiver_phone}, messageId=${msg.id}, text=${msg.text}`);
            io.to(msg.sender_phone).emit("message_edited", {
              messageId: msg.id,
              text: msg.text,
              editedAt: msg.edited_at,
              type: "direct",
            });
            io.to(msg.receiver_phone).emit("message_edited", {
              messageId: msg.id,
              text: msg.text,
              editedAt: msg.edited_at,
              type: "direct",
            });
          }
        }
        console.log(`✅ Mensaje ${messageId} editado por ${senderPhone}`);
      } catch (err) {
        console.error("❌ Error al editar mensaje:", err.message);
        socket.emit("message_error", { error: "Error al editar mensaje" });
      }
    });

    // ── Eliminar mensaje ────────────────────────────────────────────
    socket.on("delete_message", async ({ messageId, senderPhone: requestedSenderPhone, type }) => {
      const senderPhone = socket.phone || socket.user.phone;
      if (!messageId || !senderPhone) return;
      if (requestedSenderPhone && requestedSenderPhone !== senderPhone) {
        socket.emit("message_error", { error: "Identidad no válida" });
        return;
      }
      try {
        const table = type === "group" ? "GroupMessages" : "Messages";
        if (type === "group") {
          const [rows] = await pool.execute(
            `SELECT gm.*, g.name as group_name FROM ${table} gm JOIN Groups g ON gm.group_id = g.id WHERE gm.id = ? AND gm.sender_phone = ?`,
            [messageId, senderPhone],
          );
          if (rows.length > 0) {
            const msg = rows[0];
            const [membership] = await pool.execute(
              "SELECT id FROM GroupMembers WHERE group_id = ? AND user_phone = ?",
              [msg.group_id, senderPhone],
            );
            if (membership.length === 0) {
              socket.emit("message_error", { error: "Ya no perteneces a este grupo" });
              return;
            }
            await pool.execute(`DELETE FROM ${table} WHERE id = ?`, [messageId]);
            io.to(`group:${msg.group_id}`).emit("message_deleted", {
              groupId: msg.group_id,
              messageId: msg.id,
            });
          }
        } else {
          const [rows] = await pool.execute(
            `SELECT * FROM ${table} WHERE id = ? AND sender_phone = ?`,
            [messageId, senderPhone],
          );
          if (rows.length > 0) {
            const msg = rows[0];
            await pool.execute(`DELETE FROM ${table} WHERE id = ?`, [messageId]);
            io.to(msg.sender_phone).emit("message_deleted", {
              messageId: msg.id,
              type: "direct",
            });
            io.to(msg.receiver_phone).emit("message_deleted", {
              messageId: msg.id,
              type: "direct",
            });
          }
        }
        console.log(`🗑️ Mensaje ${messageId} eliminado por ${senderPhone}`);
      } catch (err) {
        console.error("❌ Error al eliminar mensaje:", err.message);
        socket.emit("message_error", { error: "Error al eliminar mensaje" });
      }
    });

    // ── Responder mensaje ───────────────────────────────────────────
    socket.on("reply_message", async ({ messageId, text, senderPhone, receiverPhone, groupId, replyToId }) => {
      if (!messageId || !text || !senderPhone || !replyToId) return;
      try {
        if (groupId) {
          // Reply in group
          const [quoted] = await pool.execute(
            `SELECT gm.*, u.name as sender_name FROM GroupMessages gm LEFT JOIN Users u ON gm.sender_phone = u.phone WHERE gm.id = ?`,
            [replyToId],
          );
          if (quoted.length === 0) return;
          await pool.execute(
            `UPDATE GroupMessages SET reply_to_id = ? WHERE id = ?`,
            [replyToId, messageId],
          );
          io.to(`group:${groupId}`).emit("message_replied", {
            groupId,
            messageId,
            replyToId,
            quotedText: quoted[0].text,
            quotedSender: quoted[0].sender_name || quoted[0].sender_phone,
          });
        } else {
          // Reply in DM
          const [quoted] = await pool.execute(
            `SELECT * FROM Messages WHERE id = ?`,
            [replyToId],
          );
          if (quoted.length === 0) return;
          await pool.execute(
            `UPDATE Messages SET reply_to_id = ? WHERE id = ?`,
            [replyToId, messageId],
          );
          const quotedSender = quoted[0].sender_phone === senderPhone ? "Tú" : (receiverPhone || quoted[0].sender_phone);
          io.to(senderPhone).emit("message_replied", {
            messageId,
            replyToId,
            quotedText: quoted[0].text,
            quotedSender,
            type: "direct",
          });
          if (receiverPhone) {
            io.to(receiverPhone).emit("message_replied", {
              messageId,
              replyToId,
              quotedText: quoted[0].text,
              quotedSender: quoted[0].sender_phone,
              type: "direct",
            });
          }
        }
        console.log(`💬 Mensaje ${messageId} respondiendo a ${replyToId}`);
      } catch (err) {
        console.error("❌ Error al responder mensaje:", err.message);
        socket.emit("message_error", { error: "Error al responder mensaje" });
      }
    });

    // ── Marcar mensajes de grupo como leídos ────────────────────────
    socket.on("mark_group_as_read", async ({ groupId, messageIds }) => {
      if (
        !groupId ||
        !messageIds ||
        !Array.isArray(messageIds) ||
        messageIds.length === 0
      )
        return;

      try {
        // Insertar registros de lectura
        const values = messageIds.map((msgId) => [msgId, socket.phone]);
        const placeholders = values.map(() => "(?, ?)").join(",");
        await pool.execute(
          `INSERT IGNORE INTO GroupMessageReadStatus (message_id, user_phone) VALUES ${placeholders}`,
          values.flat(),
        );

        // Obtener quiénes leyeron cada mensaje
        const msgPlaceholders = messageIds.map(() => "?").join(",");
        const [readers] = await pool.execute(
          `SELECT message_id, user_phone FROM GroupMessageReadStatus WHERE message_id IN (${msgPlaceholders})`,
          messageIds,
        );

        // Notificar a todos en el grupo quién leyó
        io.to(`group:${groupId}`).emit("group_messages_read", {
          groupId,
          messageIds,
          readers,
          readBy: socket.phone,
        });
      } catch (err) {
        console.error(
          "❌ Error al marcar mensajes de grupo como leídos:",
          err.message,
        );
      }
    });

    // ── Notificar cambio de miembros ────────────────────────────────
    socket.on("group_member_added", ({ groupId, memberPhone }) => {
      if (!groupId || !memberPhone) return;
      io.in(memberPhone).socketsJoin(`group:${groupId}`);
      // Notificar a todos los conectados (para que refresquen sus listas)
      io.emit("group_updated", { groupId });
      io.to(`group:${groupId}`).emit("group_member_added", {
        groupId,
        memberPhone,
      });
    });

    socket.on("group_member_removed", ({ groupId, memberPhone }) => {
      if (!groupId || !memberPhone) return;
      io.in(memberPhone).socketsLeave(`group:${groupId}`);
      io.emit("group_updated", { groupId });
      io.to(`group:${groupId}`).emit("group_member_removed", {
        groupId,
        memberPhone,
      });
    });

    socket.on("disconnect", async () => {
      console.log(`🔌 Socket desconectado: ${socket.id}`);
      const phone = socket.phone;
      if (!phone) return;

      const sockets = activeUsers.get(phone);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size === 0) {
          activeUsers.delete(phone);
          const now = new Date();
          try {
            await pool.execute(
              "UPDATE Users SET last_seen = ? WHERE phone = ?",
              [now, phone],
            );
          } catch (err) {
            console.error("Error actualizando last_seen:", err.message);
          }
          broadcastStatus({
            phone,
            status: "offline",
            lastSeen: now.toISOString(),
          });
          // Actualizar lista de conectados para todos
          io.emit("active_users", {
            online: Array.from(activeUsers.keys()),
          });
        } else {
          activeUsers.set(phone, sockets);
        }
      }
    });
  });
}
