/**
 * patient.ts — patient profile over HTTP (no browser).
 *
 * GET /patient/{BN…} returns full HTML; we reuse the existing pure parser
 * (parsePatientProfileHtml + sanitizeProfile) and convert to the shared
 * CrawlerPatientProfile — the same struct crawler/single.ts feeds to db-sync.
 * Parity with the browser path was verified live (identical structs).
 */

import {
  parsePatientProfileHtml,
  sanitizeProfile,
  type PatientProfile,
} from "../vietmis-crawler/patient-detail";
import { normalizePhone, parseViDate } from "../vietmis-crawler/parse-utils";
import type { CrawlerPatientProfile, CrawlerFileAttachment } from "../../shared/schema";
import { httpGetHtml, type HttpContext } from "./http-client";

export interface PatientListDates {
  /** "Ngày tạo" from the list page — the detail page does not carry it. */
  createdDateRaw?: string;
  /** "Ngày khám gần nhất" from the list page; derived from exams if absent. */
  lastExamDateRaw?: string;
}

/** Latest exam date (raw DD/MM/YYYY) from the exam-history table, or "". */
function deriveLastExamDateRaw(p: PatientProfile): string {
  const best = (p.exams ?? []).reduce<{ raw: string; time: number } | null>((current, exam) => {
    const raw = (exam.date ?? "").trim();
    const d = parseViDate(raw);
    if (!d) return current;
    if (!current || d.getTime() > current.time) return { raw, time: d.getTime() };
    return current;
  }, null);
  return best?.raw ?? "";
}

/**
 * Convert the crawler-internal PatientProfile → shared CrawlerPatientProfile.
 * Mirrors toSchemaProfile in crawler/single.ts so the HTTP path is drop-in.
 */
export function toSchemaProfile(
  p: PatientProfile,
  code: string,
  dates: PatientListDates = {},
): CrawlerPatientProfile {
  const derived = deriveLastExamDateRaw(p);
  const lastExamDateRaw = (dates.lastExamDateRaw ?? "").trim() || derived;

  return {
    patientCode: code,
    name: p.name,
    ageBirthRaw: p.ageBirth,
    genderRaw: p.gender,
    phoneRaw: p.phone,
    phoneNormalized: normalizePhone(p.phone),
    address: p.address,
    job: p.job,
    notes: p.notes,
    imageUrl: p.imageUrl,
    // FileAttachment and CrawlerFileAttachment are structurally identical;
    // cast mirrors crawler/single.ts (kept in lockstep with it).
    attachedFiles: p.attachedFiles as unknown as CrawlerFileAttachment[],
    exams: p.exams,
    qualityIssues: p.qualityIssues,
    createdDateRaw: dates.createdDateRaw ?? "",
    lastExamDateRaw,
  };
}

/** Fetch + parse a patient profile as the shared schema type. */
export async function fetchPatientProfile(
  ctx: HttpContext,
  code: string,
  dates: PatientListDates = {},
): Promise<CrawlerPatientProfile> {
  const html = await httpGetHtml(ctx, `/patient/${code}`);
  const cleaned = sanitizeProfile(parsePatientProfileHtml(html, code));
  return toSchemaProfile(cleaned, code, dates);
}
