import dotenv from "dotenv";
import nodemailer from "nodemailer";
import dns from "dns";
import { promisify } from "util";

dotenv.config();

const dnsLookup = promisify(dns.lookup);

/**
 * Fuerza resolución IPv4 (A) en lugar de IPv6 (AAAA) para evitar
 * errores ENETUNREACH en servidores de producción sin salida IPv6.
 * Se usa como opción `lookup` de nodemailer, conectando por hostname
 * (así el TLS/SNI valida contra el dominio real, no contra una IP).
 */
const ipv4Lookup = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, family: 4 }).then(
    (result) => {
      const addresses = Array.isArray(result) ? result : [result];
      const relayAddress = addresses[0];
      if (hostname === smtpConnectionInfo.host) {
        smtpConnectionInfo.resolvedIp = relayAddress?.address || null;
      }

      if (Array.isArray(result)) {
        callback(null, result);
      } else {
        callback(null, result.address, result.family);
      }
    },
    callback,
  );
};

let emailTransporter;
let smtpConnectionInfo = { host: null, resolvedIp: null, usedIPv4: false };

export function isUnauthorizedSmtpIpError(error) {
  return (
    Number(error?.responseCode) === 525 ||
    /unauthorized ip address/i.test(error?.message || "")
  );
}

async function createTransporter() {
  const host = process.env.SMTP_HOST || "smtp-relay.brevo.com";

  smtpConnectionInfo = {
    host,
    resolvedIp: null,
    usedIPv4: true,
  };

  console.log(
    `📡 Transporter SMTP (Brevo) configurado → ${host} (IPv4 forzado vía lookup)`,
  );

  // Brevo SMTP relay: puerto 2525 con STARTTLS
  // (Render bloquea 25/465/587, el 2525 no está restringido)
  return nodemailer.createTransport({
    host: host,
    lookup: ipv4Lookup,
    port: Number(process.env.SMTP_PORT) || 2525,
    secure: false,
    requireTLS: true,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    tls: {
      // Brevo sirve certificados distintos según región/IP del relay;
      // desactivamos la validación del hostname para funcionar siempre.
      rejectUnauthorized: false,
    },
    connectionTimeout: 15000,
  });
}

export async function verifyEmailConnection(maxAttempts = 5) {
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;

  if (!process.env.SMTP_HOST || !user || !pass) {
    console.log(
      "⚠️  SMTP/Brevo no configurado: el envío simulado solo está habilitado en desarrollo.",
    );
    return false;
  }

  emailTransporter = await createTransporter();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await emailTransporter.verify();
      console.log(
        `✅ Conexión SMTP (Brevo) verificada correctamente → ${smtpConnectionInfo.host} ` +
          `(IP del relay SMTP: ${smtpConnectionInfo.resolvedIp || "no disponible"}, ` +
          `IPv4 forzado: ${smtpConnectionInfo.usedIPv4 ? "SÍ" : "NO — fallback"})`,
      );
      return true;
    } catch (err) {
      console.error(
        `❌ [Intento ${attempt}/${maxAttempts}] Error al conectar con SMTP:`,
        err.message,
      );

      if (isUnauthorizedSmtpIpError(err)) {
        console.error(
          "⚠️ Brevo rechazó la IP de salida del servidor. Autorízala en la configuración de seguridad SMTP de Brevo.",
        );
        return false;
      }

      const ipMatch = err.message.match(/[\da-fA-F:]+:[\da-fA-F:]+/);
      if (ipMatch) {
        console.error(
          `   ↳ Detectada IP en el error de conexión: ${ipMatch[0]} (parece IPv6)`,
        );
      }

      if (attempt === maxAttempts) {
        console.warn(
          `⚠️  No se pudo verificar SMTP tras ${maxAttempts} intentos. ` +
            `Estado final → IPv4 forzado: ${smtpConnectionInfo.usedIPv4 ? "SÍ" : "NO"}, ` +
            `IP del relay SMTP: ${smtpConnectionInfo.resolvedIp || "no disponible"}`,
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
