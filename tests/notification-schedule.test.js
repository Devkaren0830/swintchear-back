import { describe, expect, it } from "vitest";
import {
  getDefaultNotificationSchedule,
  isValidTimeZone,
  isWithinNotificationSchedule,
} from "../services/libs/notificationSchedule.js";

describe("notification schedule", () => {
  it("validates IANA time zones", () => {
    expect(isValidTimeZone("America/Bogota")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });

  it("checks the configured local time and workspace-specific defaults", () => {
    const workSchedule = getDefaultNotificationSchedule("work", "America/New_York");

    expect(isWithinNotificationSchedule(workSchedule, new Date("2026-10-13T14:00:00Z"))).toBe(true);
    expect(isWithinNotificationSchedule(workSchedule, new Date("2026-10-13T23:30:00Z"))).toBe(false);
    expect(isWithinNotificationSchedule(workSchedule, new Date("2026-10-17T14:00:00Z"))).toBe(false);
  });

  it("carries an overnight schedule from its selected day into the next morning", () => {
    const schedule = {
      enabled: true,
      days: ["mon"],
      startTime: "22:00",
      endTime: "06:00",
      timeZone: "UTC",
    };

    expect(isWithinNotificationSchedule(schedule, new Date("2026-10-12T23:00:00Z"))).toBe(true);
    expect(isWithinNotificationSchedule(schedule, new Date("2026-10-13T05:00:00Z"))).toBe(true);
    expect(isWithinNotificationSchedule(schedule, new Date("2026-10-13T23:00:00Z"))).toBe(false);
  });
});
