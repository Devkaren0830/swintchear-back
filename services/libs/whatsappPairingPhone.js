export function normalizeWhatsAppPairingPhone(phone) {
  if (typeof phone !== "string") {
    throw new Error("Ingresa el número de WhatsApp con código de país.");
  }

  const input = phone.trim();
  if (!/^\+\s*[\d\s().-]+$/.test(input)) {
    throw new Error(
      "Usa el formato internacional, por ejemplo +573001234567.",
    );
  }

  const digits = input.replace(/\D/g, "");
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    throw new Error(
      "El número debe incluir el código de país y tener entre 8 y 15 dígitos.",
    );
  }

  return `+${digits}`;
}
