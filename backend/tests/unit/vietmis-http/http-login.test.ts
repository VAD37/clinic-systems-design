import { describe, it, expect, vi } from "vitest";
import { parseLoginForm, httpLogin } from "../../../src/services/vietmis-http/http-login";
import { VietmisAuthError } from "../../../src/services/vietmis-http/errors";

const LOGIN_PAGE = `<html><body>
<form action="/login.html" method="post">
  <input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="VS123">
  <input type="hidden" name="__VIEWSTATEGENERATOR" id="__VIEWSTATEGENERATOR" value="CA0B0334">
  <input type="text" name="a_login_username" id="a_login_username">
  <input type="password" name="a_login_password" id="a_login_password">
  <input type="submit" name="a_login_submit" id="a_login_submit" value="Đăng nhập">
  <input type="text" name="txt_forgot_email">
  <input type="submit" name="btn_forgot_submit" value="Gửi">
</form></body></html>`;

describe("parseLoginForm", () => {
  it("picks the right username/password/submit fields and hidden viewstate", () => {
    const f = parseLoginForm(LOGIN_PAGE, "/fallback");
    expect(f).not.toBeNull();
    expect(f!.userField).toBe("a_login_username");
    expect(f!.passField).toBe("a_login_password");
    expect(f!.submitField).toBe("a_login_submit"); // NOT username/forgot
    expect(f!.action).toBe("/login.html");
    expect(f!.hidden).toEqual({ __VIEWSTATE: "VS123", __VIEWSTATEGENERATOR: "CA0B0334" });
  });

  it("returns null when there is no password field", () => {
    expect(parseLoginForm("<form><input name='x'></form>", "/x")).toBeNull();
  });
});

// ── mock fetch that emulates the WebForms login handshake ─────────────────────
type ResArgs = { status?: number; body?: string; location?: string | null; setCookie?: string[] };
function mkRes({ status = 200, body = "", location = null, setCookie = [] }: ResArgs): Response {
  return {
    status,
    text: async () => body,
    headers: {
      get: (k: string) => (k.toLowerCase() === "location" ? location : null),
      getSetCookie: () => setCookie,
    },
  } as unknown as Response;
}

const DASHBOARD = "<html><body>Trang chủ — mmenu_profile_link</body></html>";

describe("httpLogin", () => {
  it("replays the form, sends creds, and returns the authenticated cookie jar", async () => {
    let loggedIn = false;
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      calls.push({ url: u, method, body: init?.body as string | undefined });
      if (method === "GET" && u.endsWith("/"))
        return loggedIn
          ? mkRes({ status: 200, body: DASHBOARD })
          : mkRes({ status: 302, location: "/login.html", setCookie: ["__s__=pre; path=/"] });
      if (method === "GET" && u.endsWith("/login.html")) return mkRes({ status: 200, body: LOGIN_PAGE });
      if (method === "POST" && u.endsWith("/login.html")) {
        loggedIn = true;
        return mkRes({ status: 302, location: "/", setCookie: ["__s__=authed; path=/"] });
      }
      return mkRes({ status: 404, body: "nope" });
    }) as unknown as typeof fetch;

    const cookies = await httpLogin({
      baseUrl: "https://clinic.vietmis.vn",
      username: "nurse",
      password: "secret",
      fetchImpl,
    });

    const s = cookies.find((c) => c.name === "__s__");
    expect(s?.value).toBe("authed");
    expect(s?.domain).toBe("clinic.vietmis.vn");

    const post = calls.find((c) => c.method === "POST");
    expect(post?.body).toContain("a_login_username=nurse");
    expect(post?.body).toContain("a_login_password=secret");
    expect(post?.body).toContain("__VIEWSTATE=VS123");
    expect(post?.body).toContain("a_login_submit=");
  });

  it("throws VietmisAuthError when the login page is served again", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (method === "GET" && u.endsWith("/"))
        return mkRes({ status: 302, location: "/login.html" });
      if (method === "GET" && u.endsWith("/login.html")) return mkRes({ status: 200, body: LOGIN_PAGE });
      if (method === "POST") return mkRes({ status: 200, body: LOGIN_PAGE }); // rejected → still login
      return mkRes({ status: 404 });
    }) as unknown as typeof fetch;

    await expect(
      httpLogin({ baseUrl: "https://clinic.vietmis.vn", username: "x", password: "y", fetchImpl }),
    ).rejects.toBeInstanceOf(VietmisAuthError);
  });
});
