import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "crypto";

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock("../services/libs/db.js", () => ({
  default: { execute: executeMock },
}));

import {
  deleteAdminPushToken,
  deletePushToken,
  saveAdminPushToken,
  savePushToken,
  sendAdminSupportNotification,
  sendPushNotification,
} from "../services/libs/pushNotifications.js";

describe("push notifications", () => {
  const originalFetch = globalThis.fetch;
  let privateKey;

  beforeEach(() => {
    vi.stubEnv("FIREBASE_SERVICE_ACCOUNT", "");
    vi.stubEnv("FIREBASE_PROJECT_ID", "switchear-test");
    vi.stubEnv("FIREBASE_CLIENT_EMAIL", "push-test@switchear-test.iam.gserviceaccount.com");
    vi.stubEnv("FIREBASE_PRIVATE_KEY", privateKey);
    executeMock.mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  it("stores and deletes device tokens scoped to the authenticated user", async () => {
    await savePushToken({
      userId: 7,
      token: "fcm-device-registration-token-123456",
    });
    await deletePushToken({
      userId: 7,
      token: "fcm-device-registration-token-123456",
    });

    expect(executeMock).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("INSERT INTO PushTokens"),
      expect.arrayContaining([
        7,
        expect.stringMatching(/^[a-f0-9]{64}$/),
        "fcm-device-registration-token-123456",
        "android",
        1,
      ]),
    );
    expect(executeMock).toHaveBeenNthCalledWith(
      2,
      "DELETE FROM PushTokens WHERE user_id = ? AND token_hash = ?",
      [7, expect.stringMatching(/^[a-f0-9]{64}$/)],
    );
  });

  it("sends data-only messages so Android can group notifications by conversation", async () => {
    const generatedKeyPair = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    privateKey = generatedKeyPair.privateKey;
    vi.stubEnv("FIREBASE_PRIVATE_KEY", privateKey);

    executeMock.mockResolvedValueOnce([
      [{
        token_hash: "hashed-token",
        token: "fcm-device-registration-token-123456",
        notification_style_version: 2,
      }],
    ]);
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: "test-access-token", expires_in: 3600 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ name: "projects/switchear-test/messages/1" }),
      });

    await expect(
      sendPushNotification({
        userId: 7,
        title: "María",
        body: "Hola, ¿cómo estás?",
        conversationId: "573001234567",
        workspace: "family",
      }),
    ).resolves.toEqual({ sent: 1, skipped: false });

    const [, request] = globalThis.fetch.mock.calls[1];
    const body = JSON.parse(request.body);
    expect(body.message.data).toEqual({
      type: "new_message",
      conversationId: "573001234567",
      title: "María",
      body: "Hola, ¿cómo estás?",
      workspace: "family",
    });
    expect(body.message.notification).toBeUndefined();
    expect(body.message.android).toEqual({ priority: "HIGH" });
  });

  it("keeps sending visible notifications to devices running the older app", async () => {
    const generatedKeyPair = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    privateKey = generatedKeyPair.privateKey;
    vi.stubEnv("FIREBASE_CLIENT_EMAIL", "legacy-push-test@switchear-test.iam.gserviceaccount.com");
    vi.stubEnv("FIREBASE_PRIVATE_KEY", privateKey);

    executeMock.mockResolvedValueOnce([
      [{
        token_hash: "legacy-hashed-token",
        token: "fcm-legacy-device-registration-token-123456",
        notification_style_version: 1,
      }],
    ]);
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: "legacy-access-token", expires_in: 3600 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ name: "projects/switchear-test/messages/2" }),
      });

    await sendPushNotification({
      userId: 7,
      title: "Mamá",
      body: "¿Ya llegaste?",
      conversationId: "573001234567",
      workspace: "work",
    });

    const [, request] = globalThis.fetch.mock.calls[1];
    const body = JSON.parse(request.body);
    expect(body.message.notification).toEqual({
      title: "Mamá · Trabajo",
      body: "¿Ya llegaste?",
    });
    expect(body.message.android.notification).toMatchObject({
      channel_id: "messages",
      icon: "ic_stat_switchear",
      tag: "573001234567",
    });
  });

  it("stores and removes Admin device tokens independently from user tokens", async () => {
    await saveAdminPushToken({
      adminId: 4,
      token: "fcm-admin-device-registration-token-123456",
    });
    await deleteAdminPushToken({
      adminId: 4,
      token: "fcm-admin-device-registration-token-123456",
    });

    expect(executeMock).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("INSERT INTO AdminPushTokens"),
      expect.arrayContaining([
        4,
        expect.stringMatching(/^[a-f0-9]{64}$/),
        "fcm-admin-device-registration-token-123456",
        "android",
      ]),
    );
    expect(executeMock).toHaveBeenNthCalledWith(
      2,
      "DELETE FROM AdminPushTokens WHERE admin_id = ? AND token_hash = ?",
      [4, expect.stringMatching(/^[a-f0-9]{64}$/)],
    );
  });

  it("sends support alerts to Admin devices without including message contents", async () => {
    const generatedKeyPair = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    privateKey = generatedKeyPair.privateKey;
    vi.stubEnv(
      "FIREBASE_CLIENT_EMAIL",
      "admin-push-test@switchear-test.iam.gserviceaccount.com",
    );
    vi.stubEnv("FIREBASE_PRIVATE_KEY", privateKey);

    executeMock.mockResolvedValueOnce([
      [{
        token_hash: "admin-hashed-token",
        token: "fcm-admin-device-registration-token-123456",
      }],
    ]);
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: "test-access-token", expires_in: 3600 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ name: "projects/switchear-test/messages/3" }),
      });

    await expect(
      sendAdminSupportNotification({ ticketId: 12, userPhone: "+573001234567" }),
    ).resolves.toEqual({ sent: 1, skipped: false });

    const [, request] = globalThis.fetch.mock.calls[1];
    const body = JSON.parse(request.body);
    expect(body.message.notification).toEqual({
      title: "Nuevo mensaje de soporte",
      body: "Hay un nuevo mensaje en una solicitud de soporte.",
    });
    expect(body.message.data).toMatchObject({
      type: "admin_support_message",
      ticketId: "12",
      phone: "+573001234567",
    });
    expect(JSON.stringify(body.message)).not.toContain("contenido privado");
  });
});
