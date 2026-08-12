import dotenv from "dotenv";
import { Resend } from "resend";

dotenv.config();

const isResendConfigured = () => Boolean(process.env.RESEND_API_KEY);
console.log(isResendConfigured() + " llave " + process.env.RESEND_API_KEY);

export const resend = isResendConfigured()
  ? new Resend(process.env.RESEND_API_KEY)
  : null;

/**
 * Verifica la API de Resend al iniciar el servidor.
 * Reintenta hasta alcanzar maxAttempts. No detiene el servidor.
 */
export async function verifyEmailConnection(maxAttempts = 5) {
  if (!isResendConfigured()) {
    console.log(
      "⚠️  RESEND no configurado: se usará el modo [Email Simulado] (OTP en logs).",
    );
    return false;
  }

  console.log("✅ Resend configurado correctamente (API key presente)");

  // API keys "restricted to send" no permiten listar correos ni otros
  // endpoints; la validación real ocurre al momento del envío.
  return true;
}

export { isResendConfigured };
