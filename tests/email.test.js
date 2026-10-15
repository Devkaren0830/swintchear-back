import { describe, expect, it } from "vitest";
import { isUnauthorizedSmtpIpError } from "../services/libs/email.js";

describe("SMTP IP authorization errors", () => {
  it("recognizes Brevo's 525 unauthorized IP response", () => {
    expect(
      isUnauthorizedSmtpIpError({
        responseCode: 525,
        message: "Invalid login: 525 5.7.1 Unauthorized IP address",
      }),
    ).toBe(true);
  });

  it("recognizes the unauthorized IP message without a response code", () => {
    expect(
      isUnauthorizedSmtpIpError({
        message: "Invalid login: 525 5.7.1 Unauthorized IP address",
      }),
    ).toBe(true);
  });

  it("does not classify other SMTP errors as IP authorization failures", () => {
    expect(
      isUnauthorizedSmtpIpError({
        responseCode: 535,
        message: "Invalid login: Authentication failed",
      }),
    ).toBe(false);
  });
});
