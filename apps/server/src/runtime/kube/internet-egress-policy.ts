/**
 * Fail closed on `security.egress: "internet"`. The pod label only means
 * something while the operator's NetworkPolicy selecting it exists; without
 * it the pod would get the namespace's open egress. So before such a pod is
 * created the policy is read from the sandboxes namespace, and a missing (or
 * unreadable, or invalidly named) one refuses the boot.
 */
import {
  DNS_SUBDOMAIN_MAX_LENGTH,
  DNS_SUBDOMAIN_PATTERN,
} from "../../config/config.schema.ts";
import { SandboxError } from "../../shared/errors.ts";
import { internetEgressPolicy } from "../../shared/lib/runtime-config.ts";
import type { KubeClient } from "./kube.client.ts";

/** How long a policy seen present is trusted without another read. Short:
 * a policy deleted meanwhile lets at most this window's boots through. */
const POSITIVE_CACHE_MS = 60_000;

const policyName = new RegExp(DNS_SUBDOMAIN_PATTERN);

export class InternetEgressPolicyCheck {
  private confirmed: { name: string; at: number } | undefined;

  constructor(
    private readonly kube: Pick<KubeClient, "namespace" | "resourceExists">,
    private readonly now: () => number = Date.now,
  ) {}

  /** Throws unless the configured policy exists in the sandboxes namespace. */
  async assert(): Promise<void> {
    const name = internetEgressPolicy();
    // The name goes into the API path as is: refuse anything that isn't a
    // Kubernetes object name rather than read some other path.
    if (name.length > DNS_SUBDOMAIN_MAX_LENGTH || !policyName.test(name)) {
      throw new SandboxError(
        "Cannot boot an internet-only sandbox: " +
          `kubernetes.internetEgressPolicy ${JSON.stringify(name)} is not a ` +
          "NetworkPolicy name (a DNS-1123 subdomain: lowercase letters, " +
          "digits, '-' and '.', at most 253 characters).",
        "INTERNET_EGRESS_POLICY_INVALID",
        503,
      );
    }
    const now = this.now();
    if (
      this.confirmed?.name === name &&
      now - this.confirmed.at < POSITIVE_CACHE_MS
    ) {
      return;
    }
    const where = `${this.kube.namespace}/${name}`;
    let exists: boolean;
    try {
      exists = await this.kube.resourceExists("NetworkPolicy", name);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new SandboxError(
        `Cannot boot an internet-only sandbox: reading NetworkPolicy ` +
          `${where} failed (${reason}). The server needs \`get\` on ` +
          "networking.k8s.io networkpolicies there (infra/k8s/10-rbac.yaml).",
        "INTERNET_EGRESS_POLICY_UNKNOWN",
        503,
      );
    }
    if (!exists) {
      this.confirmed = undefined;
      throw new SandboxError(
        `Cannot boot an internet-only sandbox: NetworkPolicy ${where} does ` +
          "not exist, so its egress would be unrestricted. Apply " +
          "sandbox-egress-internet from infra/k8s/86-sandbox-egress.yaml " +
          "after replacing its NODE_PUBLIC_IP token with the node's public " +
          "IP (or set kubernetes.internetEgressPolicy to your policy's name).",
        "INTERNET_EGRESS_POLICY_MISSING",
        503,
      );
    }
    this.confirmed = { name, at: now };
  }
}
