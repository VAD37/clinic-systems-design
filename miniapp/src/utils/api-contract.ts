import type {
  ClinicConfig,
  ClinicHoursOverride,
  DayHours,
  WorkingHours,
} from "./schedule";

// Hardcoded so the build never depends on Vite picking up .env.
// If you need a different host (staging, tunnel), edit these directly.
export const BACKEND_URL = "https://nocodb.example.com/miniapp";
export const GOOGLE_SHEET_URL =
  "https://script.google.com/macros/s/AKfycbxVO6U9YlMHPqHGFufIXCsH_9JJFUliHWF04OoNOTAvsDcI-gfsURXecRNzD1SpnQqc/exec";

export const BACKEND_ENDPOINTS = {
  clinicHours: "/api/v1/clinic/hours",
  appointments: "/api/v1/appointments",
  zaloProfile: "/api/v1/zalo/profile",  // replaces zaloUser + zaloPhone
} as const;

export interface AppointmentPayload {
  name: string;
  symptoms: string;
  scheduledAt: string; // ISO 8601 timestamptz
  phone?: string;
  address?: string;
  additionalHelp?: string;
}

export type BackendClinicHoursResponse = {
  ok: true;
  data: {
    working_hours: WorkingHours | null;
    clinic_hours_override: ClinicHoursOverride[];
  };
};

export type ZaloProfileData = {
  id:        string;
  name:      string | null;
  phone:     string | null;
  avatarUrl: string | null;
};

export type ZaloProfileResponse = {
  ok: true;
  data: ZaloProfileData;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

function isDayHours(value: unknown): value is DayHours {
  if (value === null) return true;
  if (typeof value !== "object" || value === undefined) return false;
  const day = value as Record<string, unknown>;
  return (
    typeof day["open"] === "string" &&
    TIME_RE.test(day["open"]) &&
    typeof day["close"] === "string" &&
    TIME_RE.test(day["close"])
  );
}

function isWorkingHours(value: unknown): value is WorkingHours {
  if (typeof value !== "object" || value === null) return false;
  const hours = value as Record<string, unknown>;
  return DAYS.every((day) => day in hours && isDayHours(hours[day]));
}

function isClinicHoursOverride(value: unknown): value is ClinicHoursOverride {
  if (typeof value !== "object" || value === null) return false;
  const o = value as Record<string, unknown>;

  if (typeof o["from"] !== "string" || !DATE_RE.test(o["from"])) return false;
  if (typeof o["to"] !== "string" || !DATE_RE.test(o["to"])) return false;
  if (typeof o["reason"] !== "string") return false;

  if (
    o["open"] !== undefined &&
    o["open"] !== null &&
    (typeof o["open"] !== "string" || !TIME_RE.test(o["open"]))
  ) {
    return false;
  }

  if (
    o["close"] !== undefined &&
    o["close"] !== null &&
    (typeof o["close"] !== "string" || !TIME_RE.test(o["close"]))
  ) {
    return false;
  }

  return true;
}

function isBackendClinicHoursResponse(value: unknown): value is BackendClinicHoursResponse {
  if (typeof value !== "object" || value === null) return false;
  const root = value as Record<string, unknown>;
  if (root["ok"] !== true) return false;
  if (typeof root["data"] !== "object" || root["data"] === null) return false;

  const data = root["data"] as Record<string, unknown>;
  const hours = data["working_hours"];
  const overrides = data["clinic_hours_override"];

  if (hours !== null && !isWorkingHours(hours)) return false;
  if (!Array.isArray(overrides) || !overrides.every(isClinicHoursOverride)) return false;

  return true;
}

export function toClinicConfigOrDefault(value: unknown, fallback: ClinicConfig): ClinicConfig {
  if (!isBackendClinicHoursResponse(value) || !value.data.working_hours) return fallback;

  return {
    working_hours: value.data.working_hours,
    clinic_hours_override: value.data.clinic_hours_override,
  };
}

export function formatDateForApi(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// Keep it dumb: miniapp schedules are always in VN timezone (+07:00).
export function formatScheduledAtForApi(date: Date, time: string): string {
  return `${formatDateForApi(date)}T${time}:00+07:00`;
}
