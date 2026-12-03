import { describe, expect, test } from "bun:test";
import { clientAddress } from "./client-address.ts";

const socket = { requestIP: () => ({ address: "9.9.9.9" }) };
const noSocket = { requestIP: () => null };

const requestWith = (headers: Record<string, string>) =>
  new Request("http://atelier.test/oauth/register", { headers });

describe("clientAddress", () => {
  test("entries a client forges on the left don't change the key", () => {
    const real = "93.184.216.34";
    const keyOf = (forged: string) =>
      clientAddress(
        requestWith({ "x-forwarded-for": `${forged}, ${real}` }),
        socket,
      );
    expect(keyOf("1.2.3.4")).toBe(real);
    expect(keyOf("5.6.7.8")).toBe(real);
    expect(keyOf("1.1.1.1, 2.2.2.2")).toBe(real);
  });

  test("private hops after the edge are skipped", () => {
    const request = requestWith({
      "x-forwarded-for": "1.2.3.4, 93.184.216.34, 10.42.0.7, 172.16.3.4",
    });
    expect(clientAddress(request, socket)).toBe("93.184.216.34");
  });

  test("IPv6 entries count, unparsable ones are skipped", () => {
    const request = requestWith({
      "x-forwarded-for": "2606:4700::1111, not-an-ip, fd00::1",
    });
    expect(clientAddress(request, socket)).toBe("2606:4700::1111");
  });

  test("without a public entry: X-Real-IP, then the socket", () => {
    const privateOnly = { "x-forwarded-for": "10.0.0.1, 127.0.0.1" };
    expect(
      clientAddress(
        requestWith({ ...privateOnly, "x-real-ip": "93.184.216.35" }),
        socket,
      ),
    ).toBe("93.184.216.35");
    expect(clientAddress(requestWith(privateOnly), socket)).toBe("9.9.9.9");
    expect(clientAddress(requestWith({}), noSocket)).toBe("unknown");
  });
});
