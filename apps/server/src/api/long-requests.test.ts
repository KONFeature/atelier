import { describe, expect, test } from "bun:test";
import { isLongRequest } from "./long-requests.ts";

describe("isLongRequest", () => {
  test("MCP and the HTTP exec route outlive the idle timeout", () => {
    expect(isLongRequest("/mcp")).toBe(true);
    expect(isLongRequest("/mcp/admin")).toBe(true);
    expect(isLongRequest("/v1/sandboxes/abc123/exec")).toBe(true);
  });

  test("everything else keeps it", () => {
    expect(isLongRequest("/v1/sandboxes/abc123")).toBe(false);
    expect(isLongRequest("/v1/sandboxes/abc123/exec/extra")).toBe(false);
    expect(isLongRequest("/v1/sandboxes/a/b/exec")).toBe(false);
    expect(isLongRequest("/api/organizations")).toBe(false);
    expect(isLongRequest("/mcpx")).toBe(false);
  });
});
