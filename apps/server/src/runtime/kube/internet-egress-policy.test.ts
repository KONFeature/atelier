/**
 * The fail-closed check behind `security.egress: "internet"`: a boot goes
 * ahead only once the configured NetworkPolicy was read back from the
 * sandboxes namespace. Missing or unreadable refuses; a present one is
 * trusted for a minute. A configured name that isn't a Kubernetes object
 * name refuses without any read.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { config } from "../../shared/lib/config.ts";
import { InternetEgressPolicyCheck } from "./internet-egress-policy.ts";
import { KubeApiError } from "./kube.client.ts";

function fakeKube(answers: Array<boolean | Error>) {
  const reads: Array<[string, string]> = [];
  return {
    reads,
    kube: {
      namespace: "atelier-sandboxes",
      resourceExists: async (kind: string, name: string) => {
        reads.push([kind, name]);
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        return answer ?? false;
      },
    },
  };
}

const savedPolicy = config.kubernetes.internetEgressPolicy;
afterEach(() => {
  config.kubernetes.internetEgressPolicy = savedPolicy;
});

describe("InternetEgressPolicyCheck", () => {
  test("reads the configured policy and passes when it exists", async () => {
    const { kube, reads } = fakeKube([true]);
    await new InternetEgressPolicyCheck(kube).assert();
    expect(reads).toEqual([["NetworkPolicy", "sandbox-egress-internet"]]);
  });

  test("a missing policy refuses, naming it and the manifest", async () => {
    const { kube } = fakeKube([false]);
    const check = new InternetEgressPolicyCheck(kube);
    const err = await check.assert().catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: "INTERNET_EGRESS_POLICY_MISSING",
      statusCode: 503,
    });
    expect((err as Error).message).toContain(
      "atelier-sandboxes/sandbox-egress-internet",
    );
    expect((err as Error).message).toContain(
      "infra/k8s/86-sandbox-egress.yaml",
    );
    expect((err as Error).message).toContain("NODE_PUBLIC_IP");
  });

  test("an unreadable policy refuses too (never read as present)", async () => {
    const { kube } = fakeKube([new KubeApiError("forbidden", 403)]);
    await expect(new InternetEgressPolicyCheck(kube).assert()).rejects.toThrow(
      /reading NetworkPolicy .* failed \(forbidden\)/,
    );
  });

  test("a present policy is trusted for a minute, then read again", async () => {
    let now = 1_000_000;
    const { kube, reads } = fakeKube([true, false]);
    const check = new InternetEgressPolicyCheck(kube, () => now);
    await check.assert();
    now += 59_000;
    await check.assert();
    expect(reads).toHaveLength(1);
    now += 2_000;
    await expect(check.assert()).rejects.toThrow(/does not exist/);
    expect(reads).toHaveLength(2);
  });

  test("a name that isn't a DNS-1123 subdomain refuses, never read", async () => {
    for (const name of [
      "../../secrets/x",
      "egress?watch=1",
      "Egress",
      "-egress",
      "egress-",
      "",
      "a".repeat(254),
    ]) {
      config.kubernetes.internetEgressPolicy = name;
      const { kube, reads } = fakeKube([true]);
      const err = await new InternetEgressPolicyCheck(kube)
        .assert()
        .catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: "INTERNET_EGRESS_POLICY_INVALID",
        statusCode: 503,
      });
      expect((err as Error).message).toContain("DNS-1123");
      expect(reads).toEqual([]);
    }
  });

  test("a dotted name of up to 253 characters is read", async () => {
    for (const name of ["egress.public-1", "a".repeat(253)]) {
      config.kubernetes.internetEgressPolicy = name;
      const { kube, reads } = fakeKube([true]);
      await new InternetEgressPolicyCheck(kube).assert();
      expect(reads).toEqual([["NetworkPolicy", name]]);
    }
  });

  test("a missing policy is never cached", async () => {
    const { kube, reads } = fakeKube([false, true]);
    const check = new InternetEgressPolicyCheck(kube, () => 0);
    await expect(check.assert()).rejects.toThrow(/does not exist/);
    await check.assert();
    expect(reads).toHaveLength(2);
  });
});
