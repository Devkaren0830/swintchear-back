import { describe, expect, it } from "vitest";
import { normalizeWhatsAppPairingPhone } from "../services/libs/whatsappPairingPhone.js";

describe("normalizeWhatsAppPairingPhone", () => {
  it("removes formatting characters while preserving the international country code", () => {
    expect(normalizeWhatsAppPairingPhone("+57 317 139 1812")).toBe(
      "+573171391812",
    );
    expect(normalizeWhatsAppPairingPhone("+57 (317) 139-1812")).toBe(
      "+573171391812",
    );
  });

  it("rejects numbers without a country code", () => {
    expect(() => normalizeWhatsAppPairingPhone("3171391812")).toThrow(
      "formato internacional",
    );
  });

  it("rejects unsupported characters and invalid E.164 lengths", () => {
    expect(() =>
      normalizeWhatsAppPairingPhone("+57abc3171391812"),
    ).toThrow("formato internacional");
    expect(() => normalizeWhatsAppPairingPhone("+57123")).toThrow(
      "entre 8 y 15 dígitos",
    );
  });
});
