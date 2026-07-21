import { describe, it, expect, vi } from "vitest";
import {
  httpGetHtml,
  httpPostForm,
  looksLikeLoginHtml,
  type HttpContext,
} from "../../../src/services/vietmis-http/http-client";
import {
  VietmisAuthError,
  VietmisNotFoundError,
  VietmisHttpError,
  VietmisTimeoutError,
  VietmisNetworkError,
} from "../../../src/services/vietmis-http/errors";

type FakeRes = { status: number; ok: boolean; text: () => Promise<string> };
const res = (status: number, body: string): FakeRes => ({
  status,
  ok: status >= 200 && status < 300,
  text: async () => body,
});

const ctx = (fetchImpl: unknown, over: Partial<HttpContext> = {}): HttpContext => ({
  baseUrl: "https://x.test",
  cookieHeader: "__s__=abc",
  fetchImpl: fetchImpl as typeof fetch,
  retries: 0,
  ...over,
});

describe("looksLikeLoginHtml", () => {
  it("detects the vietmis login page markers", () => {
    expect(looksLikeLoginHtml("<input id='a_login_username'>")).toBe(true);
    expect(looksLikeLoginHtml("Quên mật khẩu?")).toBe(true);
    expect(looksLikeLoginHtml("<div>Mã số: BN1</div>")).toBe(false);
  });
});

describe("httpGetHtml", () => {
  it("returns the body on 200 and sends the cookie header", async () => {
    const fetchImpl = vi.fn(async () => res(200, "<html>ok</html>"));
    const body = await httpGetHtml(ctx(fetchImpl), "/patient/BN1");
    expect(body).toBe("<html>ok</html>");
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Cookie).toBe("__s__=abc");
  });

  it("throws VietmisAuthError when the login page is returned", async () => {
    const fetchImpl = vi.fn(async () => res(200, "<input id='a_login_password'>"));
    await expect(httpGetHtml(ctx(fetchImpl), "/patient/BN1")).rejects.toBeInstanceOf(
      VietmisAuthError,
    );
  });

  it("throws VietmisNotFoundError on 404", async () => {
    const fetchImpl = vi.fn(async () => res(404, "nope"));
    await expect(httpGetHtml(ctx(fetchImpl), "/presc/DT404")).rejects.toBeInstanceOf(
      VietmisNotFoundError,
    );
  });

  it("throws VietmisHttpError on a non-retried 4xx", async () => {
    const fetchImpl = vi.fn(async () => res(403, "denied"));
    await expect(httpGetHtml(ctx(fetchImpl), "/x")).rejects.toBeInstanceOf(VietmisHttpError);
  });

  it("maps a TimeoutError throw to VietmisTimeoutError", async () => {
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    });
    await expect(httpGetHtml(ctx(fetchImpl), "/x")).rejects.toBeInstanceOf(VietmisTimeoutError);
  });

  it("maps an arbitrary fetch throw to VietmisNetworkError", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    await expect(httpGetHtml(ctx(fetchImpl), "/x")).rejects.toBeInstanceOf(VietmisNetworkError);
  });

  it("retries a transient 500 then succeeds", async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => (++n === 1 ? res(500, "err") : res(200, "recovered")));
    const body = await httpGetHtml(ctx(fetchImpl, { retries: 1 }), "/x");
    expect(body).toBe("recovered");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("httpPostForm", () => {
  it("urlencodes a field map and sets form content-type", async () => {
    const fetchImpl = vi.fn(async () => res(200, "<ul></ul>"));
    await httpPostForm(ctx(fetchImpl), "/ajaxh.axd", { action: "activity", t: "1" });
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect(init.body).toBe("action=activity&t=1");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
  });
});
