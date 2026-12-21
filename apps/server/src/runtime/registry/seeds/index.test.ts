import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getSeed, loadSeeds } from "./index.ts";

describe("seeds", () => {
  test("dev-security builds on dev-base", () => {
    const seed = getSeed("dev-security");
    expect(seed?.base).toBe("dev-base");
    expect(seed?.dependsOn).toEqual(["dev-base"]);
    expect(seed?.substitutions).toEqual([
      { token: "atelier/dev-base:latest", kind: "seed", seed: "dev-base" },
    ]);
  });

  // The builder refuses a seed whose token is missing from its Dockerfile,
  // but only once an admin starts the build.
  test("every substitution token appears in its seed's Dockerfile", () => {
    for (const seed of loadSeeds()) {
      if (seed.substitutions.length === 0) continue;
      const dockerfile = readFileSync(
        join(seed.contextDir, "Dockerfile"),
        "utf8",
      );
      for (const { token } of seed.substitutions) {
        expect(dockerfile).toContain(token);
      }
    }
  });
});
