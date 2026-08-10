import pool from "../libs/db.js";
import { uploadImages, uploadAudio } from "../utils/cloudinaryUpload.js";

/**
 * Registra todos los eventos de Socket.io.
 * @param {import("socket.io").Server} io
 */
export function registerSocketEvents(io) {
  const activeUsers = new Map();

  const broadcastStatus = (payload) => {
    io.emit("user_status", payload);
  };

  io.on("connection", (socket) => {
    console.log(`🔌 Socket conectado: ${socket.id}`);

    // ── El cliente se une a su sala personal (su número de teléfono) ──
    socket.on("join", (phone) => {
      socket.phone = phone;
      socket.join(phone);
      console.log(`📱 ${phone} se unió a su sala`);

      const existingSockets = activeUsers.get(phone) ?? new Set();
      existingSockets.add(socket.id);
      activeUsers.set(phone, existingSockets);

      // Informar a TODOS cuáles usuarios están en línea (incluyendo al que acaba de conectar)
      io.emit("active_users", {
        online: Array.from(activeUsers.keys()),
      });

      // Si es la primera conexión del usuario, avisar al resto
      if (existingSockets.size === 1) {
        broadcastStatus({ phone, status: "online", lastSeen: null });
      }
    });

    // ── Enviar mensaje ────────────────────────────────────────────────
    // Payload: { senderPhone, receiverPhone, text, type?, audio?, images?, videos? }
    socket.on(
      "send_message",
      async ({
        senderPhone,
        receiverPhone,
        text,
        type,
        audio,
        images,
        videos,
      }) => {
        if (!senderPhone || !receiverPhone) return;
        const validTypes = ["audio", "image", "video"];
        const msgType = validTypes.includes(type) ? type : "text";
        const msgText = msgType === "text" ? (text ?? "").trim() : "";
        if (msgType === "text" && !msgText) return;

        let msgImages = images ?? null;
        let msgAudio = audio ?? null;
        const msgVideos = videos ?? null;

        if (msgType === "image" && msgImages) {
          try {
            msgImages = await uploadImages(images);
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

        try {
          // 1. Guardar en la base de datos
          const [result] = await pool.execute(
            "INSERT INTO Messages (sender_phone, receiver_phone, text, type, audio) VALUES (?, ?, ?, ?, ?)",
            [senderPhone, receiverPhone, msgText, msgType, msgAudio],
          );

          const message = {
            id: result.insertId,
            senderPhone,
            receiverPhone,
            text: msgText,
            type: msgType,
            audio: msgAudio ?? null,
            images: msgImages ?? null,
            videos: msgVideos ?? null,
            isRead: false,
            time: new Date().toLocaleTimeString("es-CO", {
              hour: "2-digit",
              minute: "2-digit",
            }),
            createdAt: new Date().toISOString(),
          };

          // 2. Entregar al destinatario (su sala)
          io.to(receiverPhone).emit("receive_message", message);

          // 3. Confirmar al remitente (para actualizar su UI)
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
    // Payload: { senderPhone, receiverPhone }
    socket.on("load_history", async ({ senderPhone, receiverPhone }) => {
      try {
        const [rows] = await pool.execute(
          `SELECT * FROM Messages
           WHERE (sender_phone = ? AND receiver_phone = ?)
              OR (sender_phone = ? AND receiver_phone = ?)
           ORDER BY created_at ASC
           LIMIT 100`,
          [senderPhone, receiverPhone, receiverPhone, senderPhone],
        );

        const history = [];

        rows.forEach((element) => {
          history.push({
            id: element.id,
            senderPhone: element.sender_phone,
            receiverPhone: element.receiver_phone,
            text: element.text,
            type: element.type ?? "text",
            audio: element.audio ?? null,
            images:
              typeof element.images === "string"
                ? JSON.parse(element.images)
                : element.images,
            videos:
              typeof element.videos === "string"
                ? JSON.parse(element.videos)
                : element.videos,
            isRead: element.is_read === 1,
            time: new Date(element.created_at).toLocaleTimeString("es-CO", {
              hour: "2-digit",
              minute: "2-digit",
            }),
            createdAt: new Date(element.created_at).toISOString(),
            from: element.sender_phone === senderPhone ? "me" : "them",
          });
        });

        console.log("Historial", history);

        socket.emit("history_loaded", { receiverPhone, history });
      } catch (err) {
        console.error("❌ Error al cargar historial:", err.message);
      }
    });

    // ── Typing indicator ───────────────────────────────────────────
    socket.on("typing", ({ senderPhone, receiverPhone }) => {
      if (!senderPhone || !receiverPhone) return;
      io.to(receiverPhone).emit("typing", { senderPhone });
    });

    socket.on("stop_typing", ({ senderPhone, receiverPhone }) => {
      if (!senderPhone || !receiverPhone) return;
      io.to(receiverPhone).emit("stop_typing", { senderPhone });
    });

    // ── Marcar mensajes como leídos ──────────────────────────────────
    socket.on("mark_as_read", async ({ messageIds, senderPhone }) => {
      if (!messageIds || !Array.isArray(messageIds) || messageIds.length === 0)
        return;

      try {
        // Actualizar todos los mensajes como leídos
        const placeholders = messageIds.map(() => "?").join(",");
        await pool.execute(
          `UPDATE Messages SET is_read = 1 WHERE id IN (${placeholders})`,
          messageIds,
        );

        // Emitir confirmación al remitente
        io.to(senderPhone).emit("messages_read", { messageIds });
        console.log(
          `✅ Mensajes marcados como leídos: ${messageIds.join(", ")}`,
        );
      } catch (err) {
        console.error("❌ Error al marcar mensajes como leídos:", err.message);
      }
    });

    // ── Obtener último estado del usuario ────────────────────────────
    socket.on("get_user_status", async ({ userPhone, callback }) => {
      if (!userPhone || !callback) return;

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

          callback({
            phone: userPhone,
            status: isOnline ? "online" : "offline",
            lastSeen,
          });
        }
      } catch (err) {
        console.error("❌ Error al obtener estado del usuario:", err.message);
      }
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
