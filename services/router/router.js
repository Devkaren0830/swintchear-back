import { Router } from "express";
import WhatsAppService from "../controller/whatsappService.js";
import audioTranscriptionService from "../controller/audioTranscriptionService.js";
import { checkToken, generateAdminToken, checkAdminToken } from "../libs/jwt.js";
import { getQR, getConnectionStatus, logoutWhatsApp } from "../libs/whatsapp.js";

const router = Router();
const svc = new WhatsAppService();

// ── Rutas públicas ──────────────────────────────────────────────
router.get("/", (req, res) => {
  res.json({ status: "ok", message: "Switchear API running 🚀" });
});

router.post("/admin/login", async (req, res) => {
  try {
    const { username, password } = req.body;
    const pool = (await import("../libs/db.js")).default;
    const conn = await pool.getConnection();
    const [rows] = await conn.query(
      "SELECT id, username FROM Admins WHERE username = ? AND password = ?",
      [username, password],
    );
    conn.release();
    if (rows.length > 0) {
      const token = generateAdminToken(rows[0]);
      res.json({ success: true, token });
    } else {
      res.status(401).json({ success: false, error: "Credenciales inválidas" });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: "Error interno del servidor" });
  }
});

// Envía el OTP al número
router.post("/send-otp", (req, res) => svc.sendOTP(req, res));

// Verifica el OTP y devuelve el JWT
router.post("/verify-otp", (req, res) => svc.verifyOTP(req, res));

// Transcripción de audio (Preprocesamiento ffmpeg + Whisper word-timestamps + LLM refinement)
router.post("/transcribe", async (req, res) => {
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

router.post("/profile/picture", checkToken, (req, res) => svc.updateProfilePicture(req, res));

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
    res.status(200).json({ success: true, message: "Sesión de WhatsApp cerrada correctamente." });
  } catch (error) {
    console.error("Error en whatsapp-logout:", error);
    res.status(500).json({ success: false, error: "Error al cerrar sesión de WhatsApp." });
  }
});

export default router;
