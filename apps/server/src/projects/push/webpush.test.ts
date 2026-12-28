import { describe, expect, test } from "bun:test";
import {
  encryptPayload,
  fromBase64Url,
  toBase64Url,
  vapidAuthorization,
} from "./webpush.ts";

// RFC 8291 appendix A.
const AS_PUBLIC =
  "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const AS_PRIVATE = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
const UA_PUBLIC =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const AUTH = "BTBZMqHH6r4Tts7J_aSIgg";
const SALT = "DGv6ra1nlYgDCS1FRnbzlw";
const BODY =
  "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

describe("web push crypto", () => {
  test("matches the RFC 8291 appendix A vector", async () => {
    const point = fromBase64Url(AS_PUBLIC);
    const curve = { name: "ECDH", namedCurve: "P-256" };
    const keys = {
      publicKey: await crypto.subtle.importKey("raw", point, curve, true, []),
      privateKey: await crypto.subtle.importKey(
        "jwk",
        {
          kty: "EC",
          crv: "P-256",
          x: toBase64Url(point.slice(1, 33)),
          y: toBase64Url(point.slice(33)),
          d: AS_PRIVATE,
        },
        curve,
        false,
        ["deriveBits"],
      ),
    };
    const body = await encryptPayload(
      new TextEncoder().encode("When I grow up, I want to be a watermelon"),
      UA_PUBLIC,
      AUTH,
      { keys, salt: fromBase64Url(SALT) },
    );
    expect(toBase64Url(body)).toBe(BODY);
  });

  test("signs a VAPID token for the endpoint's origin", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign", "verify"],
    );
    const header = await vapidAuthorization({
      endpoint: new URL("https://fcm.googleapis.com/fcm/send/abc"),
      subject: "https://atelier.example",
      publicKey: "pub",
      privateKey: pair.privateKey,
      nowMs: 1_000_000,
    });
    const [, jwt = ""] = header.match(/^vapid t=([^,]+), k=pub$/) ?? [];
    const [head = "", claims = "", signature = ""] = jwt.split(".");
    const decode = (part: string) =>
      JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
    expect(decode(head)).toEqual({ typ: "JWT", alg: "ES256" });
    expect(decode(claims)).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_000 + 43_200,
      sub: "https://atelier.example",
    });
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        pair.publicKey,
        fromBase64Url(signature),
        new TextEncoder().encode(`${head}.${claims}`),
      ),
    ).toBe(true);
  });
});
