export type PatientFreshnessListRow = {
  code:              string;
  createdDateRaw:    string;
  lastExamDateRaw?:  string;
  lastDiagnosisRaw?: string;
  nameRaw?:          string;
  phoneRaw?:         string;
  genderRaw?:        string;
  ageBirthRaw?:      string;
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

function normalizeText(raw: string | null | undefined): string | null {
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

  const remoteName = normalizeText(listRow.nameRaw);
  const localName  = normalizeText(snapshot.fullName);
  if (remoteName !== null && remoteName !== localName) {
    reasons.push("full-name");
  }

  const remotePhone = normalizeText(listRow.phoneRaw);
  const localPhone  = normalizeText(snapshot.phoneRaw);
  if (remotePhone !== null && remotePhone !== localPhone) {
    reasons.push("phone-raw");
  }

  const remoteGender = normalizeText(listRow.genderRaw);
  const localGender  = normalizeText(snapshot.genderRaw);
  if (remoteGender !== null && remoteGender !== localGender) {
    reasons.push("gender-raw");
  }

  // NOTE: ageBirthRaw is intentionally NOT compared here.
  // The list page "Tuổi" column shows computed current age (e.g. "45") which drifts
  // every year, while the DB stores whatever the detail page returned (format varies).
  // Comparing them would trigger a full re-crawl for nearly every patient daily.

  return {
    needsRefresh: reasons.length > 0,
    reasons,
  };
}