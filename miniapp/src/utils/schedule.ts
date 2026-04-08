// ============================================================================
// Clinic schedule — types, default config, and slot-generation utilities.
// Consumed by the appointment page; server data replaces defaults on load.
// ============================================================================

// ── Types ─────────────────────────────────────────────────────────────────────

/** null = clinic is fully closed that day of the week. */
export type DayHours = {
  open: string;   // "HH:MM" 24-h — first slot starts here
  close: string;  // "HH:MM" 24-h exclusive — last slot = close − 30 min
} | null;

/** Regular weekly schedule keyed by 3-letter lowercase day. */
export type WorkingHours = {
  mon: DayHours;
  tue: DayHours;
  wed: DayHours;
  thu: DayHours;
  fri: DayHours;
  sat: DayHours;
  sun: DayHours;
};

/**
 * Date-range override — covers full closures (holidays) or modified hours.
 *   no open/close  → clinic fully closed for the entire range
 *   open + close   → modified hours replace the regular schedule for those dates
 */
export type ClinicHoursOverride = {
  from:   string;   // "YYYY-MM-DD" — first affected date (inclusive)
  to:     string;   // "YYYY-MM-DD" — last affected date (inclusive)
  open?:  string;   // "HH:MM" — omit when fully closed
  close?: string;   // "HH:MM" — omit when fully closed
  reason: string;   // shown to users, e.g. "Nghỉ lễ 30/4 - 1/5"
};

export type ClinicConfig = {
  working_hours: WorkingHours;
  clinic_hours_override: ClinicHoursOverride[];
};

// ── Default (fallback) config ─────────────────────────────────────────────────
// Matches the previous hardcoded behaviour:
//   Mon–Fri: afternoon slots 16:30–19:00  (close = 19:30, exclusive)
//   Sat:     morning  slots 09:00–11:30   (close = 12:00, exclusive)
//   Sun:     closed

export const DEFAULT_CLINIC_CONFIG: ClinicConfig = {
  working_hours: {
    mon: { open: '16:30', close: '19:30' },
    tue: { open: '16:30', close: '19:30' },
    wed: { open: '16:30', close: '19:30' },
    thu: { open: '16:30', close: '19:30' },
    fri: { open: '16:30', close: '19:30' },
    sat: { open: '09:00', close: '12:00' },
    sun: null,
  },
  clinic_hours_override: [],
};

// ── Internal helpers ──────────────────────────────────────────────────────────

/** "HH:MM" → total minutes since midnight */
function toMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

/** Total minutes since midnight → "HH:MM" */
function fromMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60).toString().padStart(2, '0');
  const m = (minutes % 60).toString().padStart(2, '0');
  return `${h}:${m}`;
}

/** Date → "YYYY-MM-DD" in local time */
function toDateString(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Maps JS Date.getDay() index (0=Sun) to WorkingHours key */
const DOW_KEYS: (keyof WorkingHours)[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Find the first override whose [from, to] range covers the given date. */
function findOverride(date: Date, overrides: ClinicHoursOverride[]): ClinicHoursOverride | undefined {
  const ds = toDateString(date);
  return overrides.find((o) => o.from <= ds && ds <= o.to);
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Generate 30-min time slots from open (inclusive) to close (exclusive).
 * e.g. open="09:00" close="12:00" → ["09:00","09:30","10:00","10:30","11:00","11:30"]
 */
export function generateSlots(open: string, close: string): string[] {
  const slots: string[] = [];
  for (let t = toMinutes(open); t < toMinutes(close); t += 30) {
    slots.push(fromMinutes(t));
  }
  return slots;
}

/**
 * Get available 30-min time slots for a date.
 * Checks overrides first; falls back to the regular weekly schedule.
 * Returns [] when the clinic is closed (override with no hours, or null day).
 */
export function getSlotsForDate(date: Date, config: ClinicConfig): string[] {
  const override = findOverride(date, config.clinic_hours_override);
  if (override) {
    if (!override.open || !override.close) return [];
    return generateSlots(override.open, override.close);
  }
  const hours = config.working_hours[DOW_KEYS[date.getDay()]];
  if (!hours) return [];
  return generateSlots(hours.open, hours.close);
}

/**
 * Returns the open/close pair for a date, or null when closed.
 * Used to render the "HH:MM – HH:MM" label above the slot grid.
 */
export function getHoursForDate(
  date: Date,
  config: ClinicConfig,
): { open: string; close: string } | null {
  const override = findOverride(date, config.clinic_hours_override);
  if (override) {
    if (!override.open || !override.close) return null;
    return { open: override.open, close: override.close };
  }
  return config.working_hours[DOW_KEYS[date.getDay()]];
}

/**
 * Returns the override reason for a date, if any.
 * Used to render an amber info banner (e.g. "Nghỉ lễ 30/4" or "Thay đổi giờ").
 */
export function getOverrideNote(date: Date, config: ClinicConfig): string | undefined {
  return findOverride(date, config.clinic_hours_override)?.reason;
}

/**
 * Returns a DayPicker Matcher function that returns true for fully-closed dates.
 * Add this alongside { before } and { after } in the DayPicker disabled array.
 */
export function buildClosedMatcher(config: ClinicConfig): (date: Date) => boolean {
  return (date) => {
    const override = findOverride(date, config.clinic_hours_override);
    if (override) return !override.open || !override.close;
    return config.working_hours[DOW_KEYS[date.getDay()]] === null;
  };
}
