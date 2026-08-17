import { Router } from "express";
import WhatsAppService from "../controller/whatsappService.js";
import audioTranscriptionService from "../controller/audioTranscriptionService.js";
import { checkToken } from "../libs/jwt.js";

const router = Router();
const svc = new WhatsAppService();

// ── Rutas públicas ──────────────────────────────────────────────
router.get("/", (req, res) => {
  res.json({ status: "ok", message: "Switchear API running 🚀" });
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

export default router;
