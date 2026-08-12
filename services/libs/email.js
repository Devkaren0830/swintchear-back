import dotenv from "dotenv";
import nodemailer from "nodemailer";
import dns from "dns";
import net from "net";
import { promisify } from "util";

dotenv.config();

const dnsLookup = promisify(dns.lookup);

/**
 * Intenta resolver IPv4 explícitamente para evitar rutas IPv6
 * que generan errores ENETUNREACH en servidores de producción.
 */
async function resolveIPv4(hostname) {
  if (net.isIP(hostname)) {
    const family = net.isIP(hostname);
    console.log(`🔎 "${hostname}" ya es una IP literal (IPv${family}).`);
    return { address: hostname, resolved: family === 4, family };
  }

  try {
    const { address } = await dnsLookup(hostname, { family: 4 });
    console.log(`✅ DNS resuelto: ${hostname} → ${address} (IPv4 confirmado)`);
    return { address, resolved: true, family: 4 };
  } catch (err) {
    console.error(
      `❌ Falló resolución IPv4 de "${hostname}": ${err.message}. ` +
        `Fallback → nodemailer resolverá el hostname por su cuenta (riesgo de IPv6).`,
    );
    return { address: hostname, resolved: false, family: null };
  }
}

let emailTransporter;
let smtpConnectionInfo = { host: null, resolvedIp: null, usedIPv4: false };

async function createTransporter() {
  const host = process.env.SMTP_HOST || "smtp-relay.brevo.com";
  const { address, resolved } = await resolveIPv4(host);

  smtpConnectionInfo = {
    host,
    resolvedIp: address,
    usedIPv4: resolved,
  };

  if (resolved) {
    console.log(
      `📡 Transporter SMTP (Brevo) configurado en modo IPv4 → conectará a ${address} (host original: ${host})`,
    );
  } else {
    console.warn(
      `📡 Transporter SMTP configurado en modo FALLBACK (sin IP forzada) → host: ${host}.`,
    );
  }

  // Brevo SMTP relay: puerto 2525 con STARTTLS
  // (Render bloquea 25/465/587, el 2525 no está restringido)
  return nodemailer.createTransport({
    host: address,
    port: Number(process.env.SMTP_PORT) || 2525,
    secure: false,
    requireTLS: true,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    tls: {
      servername: "smtp-relay.sendinblue.com",
    },
    connectionTimeout: 15000,
  });
}

export async function verifyEmailConnection(maxAttempts = 5) {
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (!process.env.SMTP_HOST || !user || !pass) {
    console.log(
      "⚠️  SMTP/Brevo no configurado: se usará el modo [Email Simulado] (OTP en logs).",
    );
    return false;
  }

  emailTransporter = await createTransporter();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await emailTransporter.verify();
      console.log(
        `✅ Conexión SMTP (Brevo) verificada correctamente → ${smtpConnectionInfo.host} ` +
          `(IP usada: ${smtpConnectionInfo.resolvedIp}, IPv4 forzado: ${smtpConnectionInfo.usedIPv4 ? "SÍ" : "NO — fallback"})`,
      );
      return true;
    } catch (err) {
      console.error(
        `❌ [Intento ${attempt}/${maxAttempts}] Error al conectar con SMTP:`,
        err.message,
      );

      const ipMatch = err.message.match(/[\da-fA-F:]+:[\da-fA-F:]+/);
      if (ipMatch) {
        console.error(
          `   ↳ Detectada IP en el error de conexión: ${ipMatch[0]} (parece IPv6)`,
        );
      }

      if (attempt === maxAttempts) {
        console.warn(
          `⚠️  No se pudo verificar SMTP tras ${maxAttempts} intentos. ` +
            `Estado final → IPv4 forzado: ${smtpConnectionInfo.usedIPv4 ? "SÍ" : "NO"}, IP: ${smtpConnectionInfo.resolvedIp}`,
        );
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  return false;
}

export function getSmtpConnectionInfo() {
  return { ...smtpConnectionInfo };
}

export { emailTransporter };