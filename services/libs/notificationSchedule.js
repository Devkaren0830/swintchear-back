const WORKSPACE_DEFAULTS = {
  personal: {
    enabled: true,
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
    startTime: "08:00",
    endTime: "22:00",
  },
  work: {
    enabled: true,
    days: ["mon", "tue", "wed", "thu", "fri"],
    startTime: "09:00",
    endTime: "18:00",
  },
  family: {
    enabled: true,
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
    startTime: "12:00",
    endTime: "23:00",
  },
};

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== "string" || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function isWithinNotificationSchedule(settings, date = new Date()) {
  if (!settings.enabled || !isValidTimeZone(settings.timeZone || "UTC")) {
    return false;
  }

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: settings.timeZone || "UTC",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const dayIndex = WEEKDAYS.indexOf(values.weekday.toLowerCase());
  const day = WEEKDAYS[dayIndex];
  const previousDay = WEEKDAYS[(dayIndex + WEEKDAYS.length - 1) % WEEKDAYS.length];
  const nowMinutes = Number(values.hour) * 60 + Number(values.minute);
  const startMinutes = Number(settings.startTime.slice(0, 2)) * 60
    + Number(settings.startTime.slice(3, 5));
  const endMinutes = Number(settings.endTime.slice(0, 2)) * 60
    + Number(settings.endTime.slice(3, 5));
  const selectedDays = settings.days || [];

  if (startMinutes > endMinutes) {
    return nowMinutes >= startMinutes
      ? selectedDays.includes(day)
      : nowMinutes <= endMinutes && selectedDays.includes(previousDay);
  }

  return selectedDays.includes(day)
    && nowMinutes >= startMinutes
    && nowMinutes <= endMinutes;
}

export function getDefaultNotificationSchedule(workspace, timeZone = "UTC") {
  return {
    ...WORKSPACE_DEFAULTS[workspace],
    timeZone,
  };
}
