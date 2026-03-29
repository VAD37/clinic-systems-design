/**
 * patient-query.expected.ts — Expected query outputs for seed data patients.
 * Typed against DB types — compile error if a field is renamed.
 */

import type { Client } from "../../../shared/schema";
import { CLIENT_IDS } from "../../../db/seed/data";

export const CLIENT_ID_P01 = CLIENT_IDS.P01;
export const CLIENT_ID_P03 = CLIENT_IDS.P03;
export const CLIENT_ID_P05 = CLIENT_IDS.P05;

export const EXPECTED_P01: {
  client:                  Partial<Client>;
  latestPrescriptionCode:  string | null;
  medicineCount:           number;
  examCount:               number;
} = {
  client: {
    full_name:    "Nguyễn Văn An",
    patient_code: "BN990101001",
    birth_year:   1949,
    gender:       "female",
    phone_normalized: "+84900000000",
  },
  latestPrescriptionCode: "DT990101002",  // most recent prescription (daysAgo(14))
  medicineCount: 6,                        // 6 medicines on DT990101002
  examCount: 2,                            // DT990101001 + DT990101002
};

export const EXPECTED_P03: {
  client: Partial<Client>;
  latestPrescriptionCode: string | null;
} = {
  client: {
    full_name:        "Nguyễn Văn An",
    patient_code:     "BN990101003",
    gender:           "male",
    phone_normalized: null,
  },
  latestPrescriptionCode: "DT990101004",  // only prescription for P03
};

export const EXPECTED_P05: {
  client:             Partial<Client>;
  latestPrescription: null;
  examCount:          0;
} = {
  client: {
    full_name:    "Nguyễn Văn An",
    patient_code: "BN990101005",
  },
  latestPrescription: null,
  examCount: 0,
};
