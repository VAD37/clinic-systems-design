import { describe, it, expect } from "vitest";
import {
  parsePrescriptionListHtml,
  toTypedPrescDetail,
} from "../../../src/services/vietmis-http/prescription";
import type { PrescDetail } from "../../../src/services/vietmis-crawler/prescription-detail";

const LIST_HTML = `
<table><tbody>
  <tr data-v="8267">
    <td>qv</td><td>1</td><td>DT260225004</td>
    <td><b>Test tên ()!@</b> &nbsp; − Mã: BN260225002<br>(Nam - 103)</td>
    <td>đau lưng</td><td>15/03/2026</td><td>Bs. Nguyễn Văn B</td><td>25/02/2026 12:52</td>
  </tr>
  <tr data-v="9">
    <td>qv</td><td>2</td><td>NOTACODE</td>
    <td><b>x</b> &nbsp; − Mã: BN111111111<br>(Nữ - 40)</td>
    <td>d</td><td></td><td></td><td>01/01/2026</td>
  </tr>
</tbody></table>`;

describe("parsePrescriptionListHtml", () => {
  it("parses a valid row and drops rows with invalid DT codes", () => {
    const rows = parsePrescriptionListHtml(LIST_HTML);
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(r.prescriptionCode).toBe("DT260225004");
    expect(r.rowId).toBe("8267");
    expect(r.patient).toEqual({
      name: "Test tên ()!@",
      patientCode: "BN260225002",
      genderRaw: "Nam",
      ageRaw: "103",
    });
    expect(r.diagnosis).toBe("đau lưng");
    expect(r.revisitDateRaw).toBe("15/03/2026");
    expect(r.doctorName).toBe("Bs. Nguyễn Văn B");
    expect(r.createdDateRaw).toBe("25/02/2026 12:52");
    expect(r.createdAt).toBeInstanceOf(Date);
  });

  it("returns [] when there are no data rows", () => {
    expect(parsePrescriptionListHtml("<table><tbody></tbody></table>")).toEqual([]);
  });
});

describe("toTypedPrescDetail", () => {
  it("maps header + medicine rows onto the shared detail struct", () => {
    const raw: PrescDetail = {
      header: {
        "Lý do khám": "tái khám",
        "Chẩn đoán": "thoái hóa",
        "Ngày tái khám": "15/03/2026",
        "Bác sĩ": "Bs. Y",
      },
      medicineRows: [["1", "Joint Formula", "2", "Chai", "Sáng 1 viên"]],
      medicineHeaders: ["STT", "Tên thuốc", "SL", "ĐVT", "Cách dùng"],
    };
    const d = toTypedPrescDetail(raw, "DT260225004");
    expect(d.prescriptionCode).toBe("DT260225004");
    expect(d.reasonForVisit).toBe("tái khám");
    expect(d.diagnosis).toBe("thoái hóa");
    expect(d.revisitDateRaw).toBe("15/03/2026");
    expect(d.doctorName).toBe("Bs. Y");
    expect(d.medicines).toHaveLength(1);
    expect(d.medicines[0]).toEqual({
      medicineIdRaw: "1",
      medicineId: 1,
      name: "Joint Formula",
      quantity: 2,
      unit: "Chai",
      usage: "Sáng 1 viên",
    });
  });

  it("tolerates a missing medicine table", () => {
    const d = toTypedPrescDetail({ header: {}, medicineRows: [], medicineHeaders: [] }, "DT1");
    expect(d.medicines).toEqual([]);
    expect(d.diagnosis).toBe("");
  });
});
