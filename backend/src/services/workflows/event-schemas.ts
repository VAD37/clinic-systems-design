/**
 * event-schemas.ts — Payload schemas for patient_workflow_events.
 *
 * event_type is stored as plain TEXT in Postgres — add new types here without DB migration.
 * Payloads contain ONLY timing config. Message content is always fetched fresh at execution time.
 */

export type PrescriptionDeliveryPayload = {
  next_exam_date_unix: number | null; // used to compute appointment_reminder scheduled_at
};

export type AppointmentReminderPayload = {
  next_exam_date_unix: number | null; // used to compute post_checkup scheduled_at
};

export type PostCheckupPayload = Record<string, never>; // no config needed

export type WorkflowEventPayloadMap = {
  prescription_delivery:  PrescriptionDeliveryPayload;
  appointment_reminder:   AppointmentReminderPayload;
  post_checkup:           PostCheckupPayload;
};

export type WorkflowEventType = keyof WorkflowEventPayloadMap;

export const WORKFLOW_EVENT_TYPES: readonly WorkflowEventType[] = [
  "prescription_delivery",
  "appointment_reminder",
  "post_checkup",
] as const;

/** Parse and validate a raw payload JSON from DB for a given event type. Throws on invalid shape. */
export function parseEventPayload<T extends WorkflowEventType>(
  eventType: T,
  raw: unknown,
): WorkflowEventPayloadMap[T] {
  if (raw === null || typeof raw !== "object") {
    throw new Error(`Invalid payload for ${eventType}: expected object, got ${typeof raw}`);
  }

  if (eventType === "prescription_delivery") {
    const p = raw as Record<string, unknown>;
    const nextExam = p["next_exam_date_unix"];
    if (nextExam !== null && nextExam !== undefined && typeof nextExam !== "number") {
      throw new Error(`prescription_delivery payload: next_exam_date_unix must be number or null`);
    }
    return { next_exam_date_unix: (nextExam as number | null) ?? null } as WorkflowEventPayloadMap[T];
  }

  if (eventType === "appointment_reminder") {
    const p = raw as Record<string, unknown>;
    const nextExam = p["next_exam_date_unix"];
    if (nextExam !== null && nextExam !== undefined && typeof nextExam !== "number") {
      throw new Error(`appointment_reminder payload: next_exam_date_unix must be number or null`);
    }
    return { next_exam_date_unix: (nextExam as number | null) ?? null } as WorkflowEventPayloadMap[T];
  }

  if (eventType === "post_checkup") {
    return {} as WorkflowEventPayloadMap[T];
  }

  throw new Error(`Unknown event type: ${eventType as string}`);
}
