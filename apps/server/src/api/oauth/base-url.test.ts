/**
 * The public base URL: configured in production, never read from a header;
 * request-derived (forwarded headers first) in local mode.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { config, dashboardUrl } from "../../shared/lib/config.ts";
import { isBaseOriginUrl, publicBaseUrl } from "./base-url.ts";

const initialMode = config.server.mode;
afterEach(() => {
  config.server.mode = initialMode;
});

const request = (url: string, headers: Record<string, string> = {}) =>
  new Request(url, { headers });

describe("publicBaseUrl", () => {
  test("production is the dashboard URL whatever the headers say", () => {
    config.server.mode = "production";
    const forged = request("http://internal:4000/x", {
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
    });
    expect(publicBaseUrl(forged)).toBe(dashboardUrl);
  });

  test("local mode follows the forwarded host and protocol", () => {
    config.server.mode = "local";
    expect(
      publicBaseUrl(
        request("http://127.0.0.1:4000/x", {
          "x-forwarded-host": "localhost:5174",
          "x-forwarded-proto": "http",
        }),
      ),
    ).toBe("http://localhost:5174");
  });

  test("local mode falls back to the request, and takes the first of a list", () => {
    config.server.mode = "local";
    expect(publicBaseUrl(request("http://127.0.0.1:4000/x"))).toBe(
      "http://127.0.0.1:4000",
    );
    expect(
      publicBaseUrl(
        request("http://127.0.0.1:4000/x", {
          "x-forwarded-host": "Atelier.Local:8443, proxy.internal",
          "x-forwarded-proto": "https, http",
        }),
      ),
    ).toBe("https://atelier.local:8443");
  });

  test("local mode ignores a forwarded host that is not a host", () => {
    config.server.mode = "local";
    expect(
      publicBaseUrl(
        request("http://127.0.0.1:4000/x", {
          "x-forwarded-host": "evil.example/path",
          "x-forwarded-proto": "javascript",
        }),
      ),
    ).toBe("http://127.0.0.1:4000");
  });
});

describe("isBaseOriginUrl", () => {
  const base = "http://localhost:5174";

  test("accepts the base's origin, any path", () => {
    expect(
      isBaseOriginUrl("http://localhost:5174/connect?request=a", base),
    ).toBe(true);
  });

  test("refuses other hosts, ports, schemes and userinfo", () => {
    for (const url of [
      "http://localhost:5175/connect",
      "https://localhost:5174/connect",
      "http://evil.example/connect",
      "http://evil.example@localhost:5174/connect",
      "http://localhost:5174@evil.example/connect",
      "javascript:alert(1)",
      "/connect",
      "not a url",
    ]) {
      expect(isBaseOriginUrl(url, base)).toBe(false);
    }
  });
});
