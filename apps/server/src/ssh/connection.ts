/**
 * What a person's SSH client needs to reach sandboxes through the gateway:
 * the advertised endpoint, the gateway's host key so the client pins it
 * instead of trusting it on first use, and the `Host` alias to configure.
 * The console builds its setup snippets (`~/.ssh/config` include,
 * `known_hosts`) and its Connect commands from it.
 */
import type { SecretService } from "../control/index.ts";
import { config, isProduction } from "../shared/lib/config.ts";
import { readInServerHostPublicKey } from "./host-key.ts";

export interface SshConnectionInfo {
  /** False when there is no gateway to reach: local mode, or a gateway that
   * never started (no host key yet). */
  available: boolean;
  /** Host and port clients dial (`domain.ssh.hostname` / `domain.ssh.port`,
   * the advertised values, not the gateway's bind port). */
  host: string;
  port: number;
  /** The gateway's public host key lines (`ssh-ed25519 AAAA…`). */
  hostKeys: string[];
  /** The `Host` alias (`domain.ssh.alias`): `ssh <sandbox-id>@<alias>`, set
   * up in `~/.ssh/<alias>/`. */
  alias: string;
}

export async function sshConnectionInfo(
  secrets: SecretService,
  alias: string,
  production = isProduction(),
): Promise<SshConnectionInfo> {
  const { hostname: host, port } = config.domain.ssh;
  const hostKey = production ? await readInServerHostPublicKey(secrets) : null;
  return {
    available: hostKey !== null,
    host,
    port,
    hostKeys: hostKey ? [hostKey] : [],
    alias,
  };
}
