import { createHash, createSign } from "crypto";
import pool from "./db.js";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const accessTokenCache = new Map();
let missingCredentialsWarningShown = false;

function readFirebaseServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) {
    try {
      const account = JSON.parse(raw);
      if (account.project_id && account.client_email && account.private_key) {
        return {
          projectId: account.project_id,
          clientEmail: account.client_email,
          privateKey: account.private_key.replace(/\\n/g, "\n"),
        };
      }
    } catch (error) {
      throw new Error(
        `FIREBASE_SERVICE_ACCOUNT debe ser JSON válido: ${error.message}`,
      );
    }
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT debe incluir project_id, client_email y private_key.",
    );
  }

  const { FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY } =
    process.env;
  if (FIREBASE_PROJECT_ID && FIREBASE_CLIENT_EMAIL && FIREBASE_PRIVATE_KEY) {
    return {
      projectId: FIREBASE_PROJECT_ID,
      clientEmail: FIREBASE_CLIENT_EMAIL,
      privateKey: FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
    };
  }
  return null;
}

export function isFirebasePushConfigured() {
  return Boolean(
    process.env.FIREBASE_SERVICE_ACCOUNT
    || (
      process.env.FIREBASE_PROJECT_ID
      && process.env.FIREBASE_CLIENT_EMAIL
      && process.env.FIREBASE_PRIVATE_KEY
    ),
  );
}

function encodeBase64Url(value) {
  return Buffer.from(value).toString("base64url");
}

async function getAccessToken(account) {
  const cached = accessTokenCache.get(account.clientEmail);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.token;
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const assertionHeader = encodeBase64Url(
    JSON.stringify({ alg: "RS256", typ: "JWT" }),
  );
  const assertionClaims = encodeBase64Url(
    JSON.stringify({
      iss: account.clientEmail,
      scope: FCM_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat: issuedAt,
      exp: issuedAt + 3600,
    }),
  );
  const unsignedAssertion = `${assertionHeader}.${assertionClaims}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsignedAssertion);
  const assertion = `${unsignedAssertion}.${signer
    .sign(account.privateKey)
    .toString("base64url")}`;

  const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok || !tokenData.access_token) {
    throw new Error(
      `Google OAuth rechazó las credenciales de Firebase (HTTP ${tokenResponse.status}).`,
    );
  }

  accessTokenCache.set(account.clientEmail, {
    token: tokenData.access_token,
    expiresAt: Date.now() + Number(tokenData.expires_in || 3600) * 1000,
  });
  return tokenData.access_token;
}

function errorCodesFromFcmResponse(responseBody) {
  return (responseBody?.error?.details || [])
    .map((detail) => detail.errorCode)
    .filter(Boolean);
}

export async function savePushToken({
  userId,
  token,
  platform = "android",
  notificationStyleVersion = 1,
}) {
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await pool.execute(
    `INSERT INTO PushTokens (
       user_id, token_hash, token, platform, notification_style_version
     )
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       user_id = VALUES(user_id),
       token = VALUES(token),
       platform = VALUES(platform),
       notification_style_version = VALUES(notification_style_version),
       updated_at = CURRENT_TIMESTAMP`,
    [userId, tokenHash, token, platform, notificationStyleVersion],
  );
}

export async function deletePushToken({ userId, token }) {
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await pool.execute(
    "DELETE FROM PushTokens WHERE user_id = ? AND token_hash = ?",
    [userId, tokenHash],
  );
}

export async function saveAdminPushToken({ adminId, token, platform = "android" }) {
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await pool.execute(
    `INSERT INTO AdminPushTokens (admin_id, token_hash, token, platform)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       admin_id = VALUES(admin_id),
       token = VALUES(token),
       platform = VALUES(platform),
       updated_at = CURRENT_TIMESTAMP`,
    [adminId, tokenHash, token, platform],
  );
}

export async function deleteAdminPushToken({ adminId, token }) {
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await pool.execute(
    "DELETE FROM AdminPushTokens WHERE admin_id = ? AND token_hash = ?",
    [adminId, tokenHash],
  );
}

export async function sendAdminSupportNotification({ ticketId, userPhone }) {
  const account = readFirebaseServiceAccount();
  if (!account) {
    if (!missingCredentialsWarningShown) {
      console.warn(
        "🔔 Notificaciones push desactivadas: configura credenciales de Firebase en el backend.",
      );
      missingCredentialsWarningShown = true;
    }
    return { sent: 0, skipped: true };
  }

  const [devices] = await pool.execute(
    "SELECT token_hash, token FROM AdminPushTokens",
  );
  if (devices.length === 0) return { sent: 0, skipped: false };

  const accessToken = await getAccessToken(account);
  const results = await Promise.all(
    devices.map(async ({ token_hash: tokenHash, token }) => {
      const response = await fetch(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.projectId)}/messages:send`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            message: {
              token,
              notification: {
                title: "Nuevo mensaje de soporte",
                body: "Hay un nuevo mensaje en una solicitud de soporte.",
              },
              data: {
                type: "admin_support_message",
                ticketId: String(ticketId),
                phone: String(userPhone || ""),
                title: "Nuevo mensaje de soporte",
                body: "Hay un nuevo mensaje en una solicitud de soporte.",
              },
              android: {
                priority: "HIGH",
                notification: {
                  channel_id: "admin_support",
                  tag: `support-${ticketId}`,
                },
              },
            },
          }),
        },
      );

      if (response.ok) return true;
      const responseBody = await response.json().catch(() => null);
      if (errorCodesFromFcmResponse(responseBody).includes("UNREGISTERED")) {
        await pool.execute(
          "DELETE FROM AdminPushTokens WHERE token_hash = ?",
          [tokenHash],
        );
        return false;
      }
      console.error(
        `❌ FCM no pudo enviar notificación Admin (HTTP ${response.status}):`,
        responseBody?.error?.status || "respuesta no válida",
      );
      return false;
    }),
  );
  return { sent: results.filter(Boolean).length, skipped: false };
}

export async function sendPushNotification({
  userId,
  title,
  body,
  conversationId,
  workspace = "personal",
}) {
  const account = readFirebaseServiceAccount();
  if (!account) {
    if (!missingCredentialsWarningShown) {
      console.warn(
        "🔔 Notificaciones push desactivadas: configura credenciales de Firebase en el backend.",
      );
      missingCredentialsWarningShown = true;
    }
    return { sent: 0, skipped: true };
  }

  const [devices] = await pool.execute(
    `SELECT token_hash, token, notification_style_version
     FROM PushTokens WHERE user_id = ?`,
    [userId],
  );
  if (devices.length === 0) return { sent: 0, skipped: false };

  const accessToken = await getAccessToken(account);
  const results = await Promise.all(
    devices.map(async ({
      token_hash: tokenHash,
      token,
      notification_style_version: notificationStyleVersion,
    }) => {
      const usesGroupedNotifications = Number(notificationStyleVersion) >= 2;
      const response = await fetch(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.projectId)}/messages:send`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            message: {
              token,
              data: {
                type: "new_message",
                conversationId: String(conversationId || "messages"),
                title: String(title || "Nuevo mensaje"),
                body: String(body || "Tienes un mensaje nuevo."),
                workspace: String(workspace || "personal"),
              },
              android: {
                priority: "HIGH",
                ...(usesGroupedNotifications
                  ? {}
                  : {
                      notification: {
                        channel_id: "messages",
                        sound: "default",
                        icon: "ic_stat_switchear",
                        color: "#10B981",
                        tag: String(conversationId || "messages"),
                      },
                    }),
              },
              ...(usesGroupedNotifications
                ? {}
                : {
                    notification: {
                      title: `${String(title || "Nuevo mensaje")} · ${workspaceLabel(workspace)}`,
                      body: String(body || "Tienes un mensaje nuevo."),
                    },
                  }),
            },
          }),
        },
      );

      if (response.ok) return true;

      const responseBody = await response.json().catch(() => null);
      if (errorCodesFromFcmResponse(responseBody).includes("UNREGISTERED")) {
        await pool.execute(
          "DELETE FROM PushTokens WHERE token_hash = ?",
          [tokenHash],
        );
        return false;
      }

      console.error(
        `❌ FCM no pudo enviar notificación (HTTP ${response.status}):`,
        responseBody?.error?.status || "respuesta no válida",
      );
      return false;
    }),
  );
  return { sent: results.filter(Boolean).length, skipped: false };
}

function workspaceLabel(workspace) {
  switch (workspace) {
    case "family":
      return "Familia";
    case "work":
      return "Trabajo";
    case "personal":
    default:
      return "Personal";
  }
}
