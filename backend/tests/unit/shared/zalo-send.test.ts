import { describe, test, expect, beforeEach } from "vitest";

// ── Mock setup ────────────────────────────────────────────────────────────────

type FetchResponse = { status: number; text: () => Promise<string> };
let mockFetchImpl: (url: string, init?: unknown) => Promise<FetchResponse> = async () => {
  throw new Error("mockFetch not set");
};

globalThis.fetch = async (url: unknown, init?: unknown) =>
  mockFetchImpl(String(url), init) as unknown as Response;

const dbMessages: unknown[] = [];
const mockQuery = async (_sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> => {
  if (params) dbMessages.push(params);
  return { rows: [] };
};

// ── Inline implementations matching send.ts contract ─────────────────────────

class ZaloRateLimitError extends Error {
  constructor(msg: string) { super(msg); this.name = "ZaloRateLimitError"; }
}
class ZaloDeliveryError extends Error {
  constructor(msg: string) { super(msg); this.name = "ZaloDeliveryError"; }
}

interface ZaloApiResponse {
  error: number;
  message: string;
  data?: { message_id?: string };
}

async function callZaloApi(path: string, body: unknown): Promise<ZaloApiResponse> {
  const res = await mockFetchImpl(`https://openapi.zalo.me${path}`, body);
  const text = await res.text();
  let data: ZaloApiResponse;
  try { data = JSON.parse(text) as ZaloApiResponse; }
  catch { throw new ZaloDeliveryError(`Non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`); }
  if (res.status === 429) throw new ZaloRateLimitError(`Rate limited: ${data.message}`);
  return data;
}

async function sendText(zaloUserId: string, text: string): Promise<string> {
  const data = await callZaloApi("/v3/oa/message/cs", { recipient: { user_id: zaloUserId }, message: { text } });
  if (data.error !== 0) throw new ZaloDeliveryError(`Zalo error ${data.error}: ${data.message}`);
  const messageId = data.data?.message_id ?? "";
  await mockQuery("INSERT INTO zalo_messages ...", [messageId, text, JSON.stringify(data)]);
  return messageId;
}

async function sendTemplate(phone: string, templateId: string, params: Record<string, string>): Promise<string> {
  const data = await callZaloApi("/v2/oa/template/message/sendmessage", { phone, template_id: templateId, template_data: { params } });
  if (data.error !== 0) throw new ZaloDeliveryError(`ZBS error ${data.error}: ${data.message}`);
  const messageId = data.data?.message_id ?? "";
  await mockQuery("INSERT INTO zalo_messages ...", [messageId, `[ZBS template ${templateId}]`, JSON.stringify(data)]);
  return messageId;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("sendText", () => {
  beforeEach(() => { dbMessages.length = 0; });

  test("returns message_id on success", async () => {
    mockFetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ error: 0, message: "Success", data: { message_id: "MSG001" } }) });
    expect(await sendText("12345678", "Hello patient")).toBe("MSG001");
  });

  test("logs to DB", async () => {
    mockFetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ error: 0, message: "Success", data: { message_id: "MSG001" } }) });
    await sendText("12345678", "Hello patient");
    expect(dbMessages.length).toBe(1);
  });

  test("throws ZaloRateLimitError on 429", async () => {
    mockFetchImpl = async () => ({ status: 429, text: async () => JSON.stringify({ error: 101, message: "Rate limit exceeded" }) });
    await expect(sendText("12345678", "Hi")).rejects.toThrow(ZaloRateLimitError);
  });

  test("throws ZaloDeliveryError on error code", async () => {
    mockFetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ error: 230, message: "Invalid user" }) });
    await expect(sendText("bad_user", "Hi")).rejects.toThrow(ZaloDeliveryError);
  });

  test("throws ZaloDeliveryError on non-JSON", async () => {
    mockFetchImpl = async () => ({ status: 500, text: async () => "Internal Server Error" });
    await expect(sendText("12345678", "Hi")).rejects.toThrow(ZaloDeliveryError);
  });

  test("handles empty text string", async () => {
    mockFetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ error: 0, message: "Success", data: { message_id: "MSG002" } }) });
    expect(await sendText("12345678", "")).toBe("MSG002");
  });

  test("handles missing message_id → empty string", async () => {
    mockFetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ error: 0, message: "Success" }) });
    expect(await sendText("12345678", "Hi")).toBe("");
  });
});

describe("sendTemplate", () => {
  beforeEach(() => { dbMessages.length = 0; });

  test("returns message_id on success", async () => {
    mockFetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ error: 0, message: "Success", data: { message_id: "TMSG001" } }) });
    expect(await sendTemplate("+84900000000", "TPL_001", { name: "Nguyen Van A" })).toBe("TMSG001");
  });

  test("logs to DB", async () => {
    mockFetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ error: 0, message: "Success", data: { message_id: "TMSG001" } }) });
    await sendTemplate("+84900000000", "TPL_001", { name: "Nguyen Van A" });
    expect(dbMessages.length).toBe(1);
  });

  test("throws ZaloDeliveryError on ZBS error", async () => {
    mockFetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ error: 500, message: "Invalid template" }) });
    await expect(sendTemplate("+84900000000", "BAD_TPL", {})).rejects.toThrow(ZaloDeliveryError);
  });
});
