export type PatientFreshnessListRow = {
  code: string;
  createdDateRaw: string;
  lastExamDateRaw?: string;
  lastDiagnosisRaw?: string;
};

import type { PatientFreshnessSnapshot } from "../../shared/schema";

export type PatientFreshnessMismatch = {
  needsRefresh: boolean;
  reasons: string[];
};

function normalizeSpaces(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export function normalizeExamDateRaw(raw: string | null | undefined): string | null {
  const value = normalizeSpaces(raw ?? "");
  if (!value) return null;

  const datePart = value.split(" ")[0] ?? "";
  if (!/^\d{2}\/\d{2}\/\d{4}$/.test(datePart)) {
    return value;
  }

  return datePart;
}

export function normalizeDiagnosisRaw(raw: string | null | undefined): string | null {
  const value = normalizeSpaces(raw ?? "");
  if (!value) return null;
  return value.toLocaleLowerCase("vi-VN");
}

export function detectPatientFreshnessMismatch(
  listRow: PatientFreshnessListRow,
  snapshot: PatientFreshnessSnapshot | null,
): PatientFreshnessMismatch {
  if (!snapshot) {
    return {
      needsRefresh: true,
      reasons: ["missing-local-patient"],
    };
  }

  const reasons: string[] = [];

  const remoteExam = normalizeExamDateRaw(listRow.lastExamDateRaw);
  const localExam = normalizeExamDateRaw(snapshot.lastExamDateRaw);
  if (remoteExam !== localExam) {
    reasons.push("last-exam-date");
  }

  const remoteDiagnosis = normalizeDiagnosisRaw(listRow.lastDiagnosisRaw);
  const localDiagnosis = normalizeDiagnosisRaw(snapshot.lastDiagnosisRaw);
  const remoteHasExamSignal = remoteExam !== null || remoteDiagnosis !== null;

  if (localDiagnosis === null && remoteHasExamSignal) {
    reasons.push("missing-last-diagnosis");
  } else if (remoteDiagnosis !== null && remoteDiagnosis !== localDiagnosis) {
    reasons.push("last-diagnosis");
  }

  return {
    needsRefresh: reasons.length > 0,
    reasons,
  };
}