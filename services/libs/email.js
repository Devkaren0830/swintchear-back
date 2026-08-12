import dotenv from "dotenv";
import nodemailer from "nodemailer";

dotenv.config();

export const emailTransporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || "smtp.gmail.com",
  port: 465,
  secure: true,
  family: 4,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
  connectionTimeout: 15000,
});

/**
 * Verifica la conexión SMTP al iniciar el servidor.
 * Reintenta hasta alcanzar maxAttempts. No detiene el servidor.
 */
export async function verifyEmailConnection(maxAttempts = 5) {
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (!process.env.SMTP_HOST || !user || !pass) {
    console.log(
      "⚠️  SMTP no configurado: se usará el modo [Email Simulado] (OTP en logs).",
    );
    return false;
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await emailTransporter.verify();
      console.log("✅ Conexión SMTP verificada correctamente →", process.env.SMTP_HOST);
      return true;
    } catch (err) {
      console.error(
        `❌ [Intento ${attempt}/${maxAttempts}] Error al conectar con SMTP:`,
        err.message,
      );
      if (attempt === maxAttempts) {
        console.warn(
          "⚠️  No se pudo verificar SMTP, pero el servidor continúa. Los correos fallarán mientras el host no tenga salida a 465/IPv4.",
        );
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  return false;
}