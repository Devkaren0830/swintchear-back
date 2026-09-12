import { describe, expect, it } from "vitest";
import { isAllowedAudioUrl } from "../services/controller/audioTranscriptionService.js";

describe("Política de URLs de transcripción", () => {
  it("permite URLs HTTPS de Cloudinary", () => {
    expect(
      isAllowedAudioUrl("https://res.cloudinary.com/demo/video/upload/audio.ogg"),
    ).toBe(true);
  });

  it("rechaza HTTP y dominios externos", () => {
    expect(isAllowedAudioUrl("http://res.cloudinary.com/audio.ogg")).toBe(false);
    expect(isAllowedAudioUrl("https://example.com/audio.ogg")).toBe(false);
  });

  it("rechaza URLs inválidas", () => {
    expect(isAllowedAudioUrl("not-a-url")).toBe(false);
    expect(isAllowedAudioUrl("file:///etc/passwd")).toBe(false);
  });
});
