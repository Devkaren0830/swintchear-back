import dotenv from "dotenv";
import nodemailer from "nodemailer";
import dns from "dns";
import net from "net";
import { promisify } from "util";

dotenv.config();

const dnsLookup = promisify(dns.lookup);

/**
 * Intenta resolver IPv4 explícitamente.
 * Devuelve { address, resolved } donde resolved indica si se logró
 * una resolución real (true) o si se está usando fallback (false).
 */
async function resolveIPv4(hostname) {
  // Si ya es una IP literal, no hace falta resolver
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
  const host = process.env.SMTP_HOST || "smtp.gmail.com";
  const { address, resolved, family } = await resolveIPv4(host);

  smtpConnectionInfo = {
    host,
    resolvedIp: address,
    usedIPv4: resolved,
  };

  // Log de estado final, inequívoco
  if (resolved) {
    console.log(
      `📡 Transporter SMTP configurado en modo IPv4 → conectará a ${address} (host original: ${host})`,
    );
  } else {
    console.warn(
      `📡 Transporter SMTP configurado en modo FALLBACK (sin IP forzada) → host: ${host}. ` +
        `Si el error ENETUNREACH con dirección "2a00:..." vuelve a aparecer, la causa es 100% falta de ruta IPv6 en el servidor.`,
    );
  }

  return nodemailer.createTransport({
    host: address,
    port: 587,
    secure: false, // STARTTLS, no TLS implícito
    requireTLS: true,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    tls: {
      servername: host,
    },
    connectionTimeout: 15000,
  });
}

export async function verifyEmailConnection(maxAttempts = 5) {
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (!process.env.SMTP_HOST || !user || !pass) {
    console.log(
      "⚠️  SMTP no configurado: se usará el modo [Email Simulado] (OTP en logs).",
    );
    return false;
  }

  emailTransporter = await createTransporter();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await emailTransporter.verify();
      console.log(
        `✅ Conexión SMTP verificada correctamente → ${smtpConnectionInfo.host} ` +
          `(IP usada: ${smtpConnectionInfo.resolvedIp}, IPv4 forzado: ${smtpConnectionInfo.usedIPv4 ? "SÍ" : "NO — fallback"})`,
      );
      return true;
    } catch (err) {
      console.error(
        `❌ [Intento ${attempt}/${maxAttempts}] Error al conectar con SMTP:`,
        err.message,
      );

      // Si el error trae una IP en el mensaje, la mostramos para diagnóstico rápido
      const ipMatch = err.message.match(/[\da-fA-F:]+:[\da-fA-F:]+/); // heurística simple para IPv6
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

// Getter útil si quieres consultar el estado desde otro módulo (ej. un endpoint /health)
export function getSmtpConnectionInfo() {
  return { ...smtpConnectionInfo };
}

export { emailTransporter };
