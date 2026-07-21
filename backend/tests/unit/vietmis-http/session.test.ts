import { describe, it, expect, vi } from "vitest";
import {
  VietmisSession,
  serializeCookies,
  type CookieLike,
} from "../../../src/services/vietmis-http/session";
import { VietmisAuthError } from "../../../src/services/vietmis-http/errors";

const S = (name: string, value: string, domain = "clinic.vietmis.vn"): CookieLike => ({
  name,
  value,
  domain,
});

describe("serializeCookies", () => {
  it("joins vietmis cookies and drops off-domain ones", () => {
    const header = serializeCookies([
      S("__s__", "abc"),
      S("lang", "vi"),
      S("ga", "z", "google.com"),
    ]);
    expect(header).toBe("__s__=abc; lang=vi");
  });
});

describe("VietmisSession", () => {
  it("uses the cached identity cookie without logging in", async () => {
    const login = vi.fn(async () => [S("__s__", "fresh")]);
    const session = new VietmisSession({
      loadCached: () => [S("__s__", "cached"), S("lang", "vi")],
      login,
    });
    expect(await session.ensure()).toBe("__s__=cached; lang=vi");
    expect(login).not.toHaveBeenCalled();
  });

  it("falls back to headless login when the cache has no identity key", async () => {
    const login = vi.fn(async () => [S("__s__", "fresh"), S("lang", "vi")]);
    const session = new VietmisSession({ loadCached: () => null, login });
    expect(await session.ensure()).toBe("__s__=fresh; lang=vi");
    expect(login).toHaveBeenCalledOnce();
  });

  it("ignores a cached cookie set that lacks the identity key", async () => {
    const login = vi.fn(async () => [S("__s__", "fresh")]);
    const session = new VietmisSession({ loadCached: () => [S("lang", "vi")], login });
    expect(await session.ensure()).toBe("__s__=fresh");
    expect(login).toHaveBeenCalledOnce();
  });

  it("refresh() throws VietmisAuthError when login yields no identity cookie", async () => {
    const session = new VietmisSession({
      loadCached: () => null,
      login: async () => [S("lang", "vi")],
    });
    await expect(session.refresh()).rejects.toBeInstanceOf(VietmisAuthError);
  });
});
