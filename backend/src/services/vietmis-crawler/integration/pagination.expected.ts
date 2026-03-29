export interface PaginationExpectedConfig {
  patientListPath: string;
  prescriptionListPath: string;
  patientHasCalendarControls: boolean;
  prescriptionHasCalendarControls: boolean;
  pageSizeTarget: number;
  minUniquePatientCodesAcross2Pages: number;
  minUniquePrescriptionCodesAcross2Pages: number;
}

export const EXPECTED_PAGINATION: PaginationExpectedConfig = {
  patientListPath: "/_a1_1-117_14-patient_2-1.html",
  prescriptionListPath: "/_a1_1-117_14-presc_2-1.html",
  patientHasCalendarControls: false,
  prescriptionHasCalendarControls: true,
  pageSizeTarget: 200,
  minUniquePatientCodesAcross2Pages: 25,
  minUniquePrescriptionCodesAcross2Pages: 25,
};
