import { describe, it, expect } from "vitest";
import { parseActivityHtml } from "../../../src/services/vietmis-http/activity";

// Real fragment shape captured from POST /ajaxh.axd action=activity&t=1
const SAMPLE = `<ul><li class="item"><div class="t"><div class="code">DT990000001</div><div class="name">Nguyễn Văn An (#BN990000001)<div>- Nhiễm trùn vết mổ / KHX đùi phải 2 tháng</div></div></div><div class="f"><div class="date"> 09:11</div><div class="view"><div onclick="__view_(this)" data-t="presc" data-v="DT990000001" data-lbl="Đơn thuốc: DT990000001">Chi tiết</div></div><div class="status">Bs. Nguyễn Văn B</div></div></li></ul>`;

describe("parseActivityHtml", () => {
  it("extracts code, patient name/id, diagnosis, date and doctor", () => {
    const items = parseActivityHtml(SAMPLE);
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({
      code: "DT990000001",
      patientName: "Nguyễn Văn An",
      patientId: "BN990000001",
      diagnosis: "Nhiễm trùn vết mổ / KHX đùi phải 2 tháng",
      date: "09:11",
      doctor: "Bs. Nguyễn Văn B",
    });
  });

  it("returns an empty array for an empty feed", () => {
    expect(parseActivityHtml("<ul></ul>")).toEqual([]);
    expect(parseActivityHtml("")).toEqual([]);
  });

  it("handles a name without an embedded patient code", () => {
    const html = `<ul><li class="item"><div class="t"><div class="code">HD1</div><div class="name">Nguyễn Văn An</div></div><div class="f"><div class="date">28/3 12:39</div><div class="status">510,000</div></div></li></ul>`;
    const [item] = parseActivityHtml(html);
    expect(item.patientName).toBe("Nguyễn Văn An");
    expect(item.patientId).toBe("");
  });
});
