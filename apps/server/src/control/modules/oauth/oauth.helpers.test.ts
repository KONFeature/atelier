import { describe, expect, test } from "bun:test";
import {
  isValidCodeChallenge,
  newAccessToken,
  newAuthorizationCode,
  newDynamicClientId,
  newRefreshToken,
  newRequestId,
  normalizeResource,
  parseRedirectUri,
  parseScopes,
  redirectUriMatches,
  resolveGrantScope,
  scopeCovers,
  sha256Hex,
  verifyPkceS256,
} from "./oauth.helpers.ts";
import { pkcePair } from "./oauth.test-support.ts";

const BASE = "https://atelier.example.com";

describe("redirect URIs", () => {
  test("https and loopback http are valid", () => {
    for (const uri of [
      "https://app.example.com/cb",
      "https://app.example.com/cb?x=1",
      "http://127.0.0.1:5000/cb",
      "http://[::1]:5000/cb",
      "http://localhost:5000/cb",
      "http://localhost/cb",
    ]) {
      expect(parseRedirectUri(uri)).toBeDefined();
    }
  });

  test("everything else is refused", () => {
    for (const uri of [
      "http://example.com/cb",
      "cursor://anysphere.cursor/callback",
      "javascript:alert(1)",
      "https://user:pw@app.example.com/cb",
      "https://app.example.com/cb#frag",
      "https://app.example.com/cb#",
      "/relative",
      "",
      42,
      undefined,
    ]) {
      expect(parseRedirectUri(uri)).toBeUndefined();
    }
  });

  test("loopback matches on any port, including localhost", () => {
    expect(
      redirectUriMatches(
        "http://127.0.0.1:1111/cb",
        "http://127.0.0.1:2222/cb",
      ),
    ).toBe(true);
    expect(
      redirectUriMatches(
        "http://localhost/callback",
        "http://localhost:54012/callback",
      ),
    ).toBe(true);
    expect(redirectUriMatches("http://[::1]/cb", "http://[::1]:9/cb")).toBe(
      true,
    );
  });

  test("loopback still needs the same host, path and query", () => {
    expect(
      redirectUriMatches("http://localhost/cb", "http://127.0.0.1:9/cb"),
    ).toBe(false);
    expect(
      redirectUriMatches("http://localhost/cb", "http://localhost:9/other"),
    ).toBe(false);
    expect(
      redirectUriMatches(
        "http://localhost/cb?a=1",
        "http://localhost:9/cb?a=2",
      ),
    ).toBe(false);
  });

  test("https is an exact string match", () => {
    expect(
      redirectUriMatches(
        "https://app.example.com/cb",
        "https://app.example.com/cb",
      ),
    ).toBe(true);
    expect(
      redirectUriMatches(
        "https://app.example.com/cb",
        "https://app.example.com:8443/cb",
      ),
    ).toBe(false);
    expect(
      redirectUriMatches(
        "https://app.example.com/cb",
        "https://app.example.com/cb2",
      ),
    ).toBe(false);
  });
});

describe("resources", () => {
  test("the three resources normalize to a class", () => {
    expect(normalizeResource(BASE, BASE)).toEqual({
      resource: BASE,
      resourceClass: "root",
    });
    expect(normalizeResource(`${BASE}/`, BASE)?.resourceClass).toBe("root");
    expect(normalizeResource(`${BASE}/mcp/`, BASE)).toEqual({
      resource: `${BASE}/mcp`,
      resourceClass: "mcp",
    });
    expect(
      normalizeResource("HTTPS://Atelier.Example.com/mcp/admin", BASE),
    ).toEqual({
      resource: `${BASE}/mcp/admin`,
      resourceClass: "mcp-admin",
    });
  });

  test("another origin, path, query, fragment or userinfo is refused", () => {
    for (const raw of [
      "https://other.example.com",
      "http://atelier.example.com",
      `${BASE}:8443`,
      `${BASE}/v1`,
      `${BASE}/mcp/other`,
      `${BASE}/mcp?x=1`,
      `${BASE}/mcp#x`,
      `${BASE}#`,
      "https://u:p@atelier.example.com/mcp",
      "not a url",
    ]) {
      expect(normalizeResource(raw, BASE)).toBeUndefined();
    }
  });
});

describe("scopes", () => {
  test("unknown scopes are ignored", () => {
    expect(parseScopes("openid offline_access profile")).toEqual([]);
    expect(parseScopes("openid mcp")).toEqual(["mcp"]);
    expect(parseScopes(undefined)).toEqual([]);
  });

  test("mcp and full together collapse to full", () => {
    expect(resolveGrantScope(parseScopes("mcp full"), "mcp", true)).toBe(
      "full",
    );
  });

  test("defaults by resource class", () => {
    expect(resolveGrantScope([], "mcp", true)).toBe("mcp");
    expect(resolveGrantScope([], "mcp-admin", true)).toBe("full");
    expect(resolveGrantScope([], "root", true)).toBe("full");
    expect(resolveGrantScope([], "root", false)).toBe("mcp");
  });

  test("full covers mcp, not the other way", () => {
    expect(scopeCovers("full", "mcp")).toBe(true);
    expect(scopeCovers("mcp", "mcp")).toBe(true);
    expect(scopeCovers("mcp", "full")).toBe(false);
  });
});

describe("PKCE", () => {
  test("S256 verifies the matching verifier only", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256(`${verifier.slice(1)}b`, challenge)).toBe(false);
    expect(verifyPkceS256(verifier, challenge.slice(1))).toBe(false);
  });

  test("the RFC 7636 test vector", () => {
    expect(
      verifyPkceS256(
        "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      ),
    ).toBe(true);
  });

  test("a challenge is 43 to 128 unreserved characters", () => {
    expect(isValidCodeChallenge("a".repeat(43))).toBe(true);
    expect(isValidCodeChallenge("a".repeat(128))).toBe(true);
    expect(isValidCodeChallenge("a".repeat(42))).toBe(false);
    expect(isValidCodeChallenge("a".repeat(129))).toBe(false);
    expect(isValidCodeChallenge(`${"a".repeat(42)}+`)).toBe(false);
  });
});

describe("random values", () => {
  test("formats and lengths", () => {
    expect(newAccessToken()).toMatch(/^ato_[a-z0-9]{43}$/);
    expect(newRefreshToken()).toMatch(/^atr_[a-z0-9]{43}$/);
    expect(newAuthorizationCode()).toMatch(/^[a-z0-9]{43}$/);
    expect(newRequestId()).toMatch(/^[a-z0-9]{32}$/);
    expect(newDynamicClientId()).toMatch(/^atlc_[a-z0-9]{24}$/);
    expect(newAccessToken()).not.toBe(newAccessToken());
  });

  test("sha256 is the hex digest", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
