import { describe, expect, test } from "bun:test";
import { RateLimiter } from "./rate-limit.ts";

describe("RateLimiter", () => {
  test("allows `limit` hits per window and then refuses", () => {
    const limiter = new RateLimiter(2, 1000);
    expect(limiter.allow("a", 0)).toBe(true);
    expect(limiter.allow("a", 10)).toBe(true);
    expect(limiter.allow("a", 20)).toBe(false);
    expect(limiter.allow("b", 20)).toBe(true);
  });

  test("refused hits do not extend the window; old hits expire", () => {
    const limiter = new RateLimiter(1, 1000);
    expect(limiter.allow("a", 0)).toBe(true);
    expect(limiter.allow("a", 900)).toBe(false);
    expect(limiter.allow("a", 1001)).toBe(true);
  });

  test("remembers a bounded number of keys", () => {
    const limiter = new RateLimiter(1, 1000, 2);
    limiter.allow("a", 0);
    limiter.allow("b", 1);
    limiter.allow("c", 2);
    // "a" was dropped to make room: it is allowed again within the window.
    expect(limiter.allow("a", 3)).toBe(true);
    expect(limiter.allow("c", 4)).toBe(false);
  });
});
