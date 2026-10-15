import { beforeEach, describe, expect, it, vi } from "vitest";

const { selectMock } = vi.hoisted(() => ({
  selectMock: vi.fn(),
}));

vi.mock("../services/libs/db.js", () => ({
  default: {},
}));

vi.mock("../services/utils/utils_db.js", () => ({
  default: class {
    select = selectMock;
  },
}));

vi.mock("../services/libs/whatsapp.js", () => ({
  sendWhatsAppMessage: vi.fn(),
  getConnectionStatus: vi.fn(),
  markNumberAsVerified: vi.fn(),
}));

import WhatsAppService from "../services/controller/whatsappService.js";

describe("email OTP delivery", () => {
  beforeEach(() => {
    selectMock.mockReset();
  });

  it("rejects email delivery without touching the database", async () => {
    const service = new WhatsAppService();
    const response = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };

    await service.sendOTP(
      {
        body: {
          phoneNumber: "5551234567",
          countryCode: "+1",
          deliveryMethod: "email",
        },
      },
      response,
    );

    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.json).toHaveBeenCalledWith({
      success: false,
      message:
        "El envío de códigos por correo está temporalmente desactivado. Selecciona WhatsApp.",
    });
    expect(selectMock).not.toHaveBeenCalled();
  });
});
