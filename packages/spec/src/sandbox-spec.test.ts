import { describe, expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import { mergeSandboxSecurity, SandboxSpecSchema } from "./sandbox-spec.ts";

describe("mergeSandboxSecurity", () => {
  test("nothing asked: absent", () => {
    expect(mergeSandboxSecurity()).toBeUndefined();
    expect(mergeSandboxSecurity(undefined, {})).toBeUndefined();
    expect(mergeSandboxSecurity({ privileged: false })).toBeUndefined();
  });

  test("privileged if any asks for it", () => {
    expect(mergeSandboxSecurity({}, { privileged: true })).toEqual({
      privileged: true,
    });
  });

  test("the narrower egress wins", () => {
    expect(
      mergeSandboxSecurity({ egress: "open" }, { egress: "internet" }),
    ).toEqual({ egress: "internet" });
    expect(mergeSandboxSecurity({ egress: "open" })).toEqual({
      egress: "open",
    });
  });

  test("both fields combine across requests", () => {
    expect(
      mergeSandboxSecurity({ privileged: true }, { egress: "internet" }),
    ).toEqual({ privileged: true, egress: "internet" });
  });
});

describe("SandboxSpecSchema security", () => {
  const base = {
    source: { image: "dev-base" },
    resources: { vcpus: 1, memoryMb: 1024 },
  };

  test("accepts a security block", () => {
    expect(
      Value.Check(SandboxSpecSchema, {
        ...base,
        security: { privileged: true, egress: "internet" },
      }),
    ).toBe(true);
  });

  test("rejects an unknown egress or field", () => {
    expect(
      Value.Check(SandboxSpecSchema, {
        ...base,
        security: { egress: "none" },
      }),
    ).toBe(false);
    expect(
      Value.Check(SandboxSpecSchema, {
        ...base,
        security: { capabilities: ["NET_ADMIN"] },
      }),
    ).toBe(false);
  });
});
