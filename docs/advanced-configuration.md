# Advanced Configuration

Atelier deploys only the server and console: plain Kubernetes manifests under
**`infra/k8s`** (Deployment, Service, Ingress, config ConfigMap, secrets, PVC,
RBAC, forward-auth and network policy). See
[`infra/k8s/README.md`](../infra/k8s/README.md) for the apply sequence.

Cluster infra (Kata runtime, cert-manager ClusterIssuer, TopoLVM and the
snapshot class, OCI registry, BuildKit) is installed separately and
referenced by name from the app config. See the
[Setup Guide](setup.md#prerequisites).

## How configuration is layered

Resolution order: environment variables, then the config file
(`ATELIER_CONFIG`, default `/etc/atelier/sandbox.config.json`), then built-in
defaults. The schema lives in `apps/server/src/config/config.schema.ts` and
the generated JSON Schema is `apps/server/schemas/atelier.config.schema.json`
(`bun run --filter @atelier/server generate-schema` regenerates it; a full
example is `apps/server/schemas/sandbox.config.full-example.json`).

**The config file is strict.** The server refuses to start when the file is
not valid JSON, is not an object, or contains a key the schema does not know.
The error names the keys, for example `Config file ... has unknown keys:
ports.terminal`. Environment variables are mapped by name and are not checked
for unknown names, so a stale env var is silently ignored.

Keys fall into two groups.

| Group | Set by | Console |
|-------|--------|---------|
| **Infrastructure** | The deployment: config file or env | Shown read-only on Settings > Config under "Set by deployment" |
| **Operational** | A server admin, from Settings > Config | Editable, unless the file or an env var sets the key (then it is locked and shows what locked it) |

Leave operational keys out of `30-config.yaml` so they stay editable. Setting
one there pins it. Stored overrides of an infrastructure key from an older
version are ignored.

## Config file

```jsonc
{
  "domain": {
    "baseDomain": "example.com",       // all tool hosts hang off this
    "dashboard": "atelier.example.com",
    "ssh": { "port": 2222, "hostname": "ssh.example.com", "listenPort": 2222, "upstreamUser": "dev" }
  },
  "auth": {
    "allowedOrg": "my-github-org",     // optional GitHub org gate
    "allowedUsers": [],                // optional username allow-list
    "defaultOrg": "my-team"            // slug of the team org, see below
  },
  "server": { "mode": "production", "port": 4000, "host": "0.0.0.0" },
  "runtime": { "backend": "kubernetes" },
  "kubernetes": {
    "namespace": "atelier-v2-sandboxes",
    "runtimeClass": "kata-atelier-clh-rs",
    "ingressClassName": "traefik",
    "toolIngressClusterIssuer": "letsencrypt-prod",
    "registryUrl": "zot.zot.svc:5000",
    "toolsetRegistryUrl": "atelier-v2-toolsets.atelier-v2-system.svc:5000", // sandboxes' toolset pulls/pushes
    "storageClass": "topolvm-thin",
    "volumeSnapshotClass": "atelier-snapshots",
    "vsCodeIngressAnnotations": { "traefik.ingress.kubernetes.io/router.middlewares": "<ns>-atelier-forward-auth@kubernetescrd" },
    "wakeIngressAnnotations": { "traefik.ingress.kubernetes.io/router.middlewares": "<ns>-atelier-wake@kubernetescrd" }
  },
  "imageBuilder": { "kind": "buildkit", "endpoint": "tcp://buildkitd.buildkit.svc:1234" }
}
```

Secrets (GitHub OAuth, JWT, secrets-at-rest key) come from env, injected from
the `atelier-v2-secrets` Secret, and override the file. The exact
`kubectl create secret` command is in `infra/k8s/README.md`.

### Infrastructure keys (deployment-set, read-only in the console)

| Key | Env var | Default |
|-----|---------|---------|
| `domain.baseDomain` | `ATELIER_BASE_DOMAIN` | `localhost` |
| `domain.dashboard` | `ATELIER_DASHBOARD_DOMAIN` | `sandbox.{baseDomain}` |
| `domain.ssh.port` | `ATELIER_SSH_PROXY_PORT` | `2222` (the port advertised in SSH URLs and the console's SSH setup snippets; on k3s it must equal the NodePort) |
| `domain.ssh.hostname` | `ATELIER_SSH_PROXY_HOSTNAME` | `ssh.{baseDomain}` (also in the setup snippets, with the gateway's host key pinned in `known_hosts`) |
| `domain.ssh.listenPort` | `ATELIER_SSH_LISTEN_PORT` | `2222` (what the in-server gateway binds) |
| `domain.ssh.upstreamUser` | `ATELIER_SSH_UPSTREAM_USER` | `dev` |
| `auth.github.clientId` / `clientSecret` | `ATELIER_GITHUB_CLIENT_ID` / `_SECRET` | empty (required in production) |
| `auth.jwtSecret` | `ATELIER_JWT_SECRET` | dev default (rejected in production) |
| `auth.allowedOrg` | `ATELIER_AUTH_ALLOWED_ORG` | unset |
| `auth.allowedUsers` | `ATELIER_AUTH_ALLOWED_USERS` | `[]` |
| `auth.defaultOrg` | `ATELIER_DEFAULT_ORG` | unset |
| `server.mode` | `ATELIER_SERVER_MODE` | `production` (`production` or `local`) |
| `server.port` / `server.host` | `ATELIER_SERVER_PORT` / `_HOST` | `4000` / `0.0.0.0` |
| `runtime.backend` | `ATELIER_RUNTIME_BACKEND` | `kubernetes` (or `docker`) |
| `ports.agent` | `ATELIER_AGENT_PORT` | `9998` |
| `kubernetes.namespace` | `ATELIER_K8S_NAMESPACE` | `atelier-sandboxes` |
| `kubernetes.kubeconfig` | `ATELIER_K8S_KUBECONFIG` | `/etc/rancher/k3s/k3s.yaml` (ignored in-cluster) |
| `kubernetes.runtimeClass` | `ATELIER_K8S_RUNTIME_CLASS` | `kata-atelier-clh-rs` |
| `kubernetes.ingressClassName` | `ATELIER_K8S_INGRESS_CLASS` | empty |
| `kubernetes.toolIngressClusterIssuer` | `ATELIER_K8S_TOOL_INGRESS_ISSUER` | empty (no TLS on tool Ingresses) |
| `kubernetes.registryUrl` | `ATELIER_K8S_REGISTRY_URL` | empty (local Docker daemon) |
| `kubernetes.toolsetRegistryUrl` | `ATELIER_K8S_TOOLSET_REGISTRY_URL` | empty (`kubernetes.registryUrl`); the host sandboxes pull and push toolsets on, see [Keep sandboxes off the image registry](#keep-sandboxes-off-the-image-registry) |
| `kubernetes.internetEgressPolicy` | `ATELIER_K8S_INTERNET_EGRESS_POLICY` | `sandbox-egress-internet`; the NetworkPolicy an internet-only sandbox needs, see [Allow internet-only sandboxes](#allow-internet-only-sandboxes) |
| `kubernetes.storageClass` | `ATELIER_K8S_STORAGE_CLASS` | empty (cluster default) |
| `kubernetes.volumeSnapshotClass` | `ATELIER_K8S_VOLUME_SNAPSHOT_CLASS` | empty (cluster default) |
| `kubernetes.vsCodeIngressAnnotations` | none (file only) | `{}`; put on every Ingress whose port has `auth: "forward"` |
| `kubernetes.wakeIngressAnnotations` | none (file only) | `{}`; put on public Ingresses without forward-auth (previews) so they resume a paused sandbox |
| `imageBuilder.*` (`kind`, `image`, `endpoint`, `dockerHost`, `platform`, `cacheRepo`, `insecureRegistry`, `tls.secretName`, `tls.serverName`) | `ATELIER_IMAGE_BUILDER_*` | `kind=docker` |
| `serviceAccounts` | none (file only; secrets from the env vars it names) | `[]`; see [Service accounts](service-accounts.md#declaring-service-accounts-in-the-config) |

`auth.defaultOrg` is the slug of the team org. Every user who passes the
GitHub gate joins it as `member` on first login, it is the default spawn org,
and its owners are the server admins (config, image builds, toolset publish,
prebuild delete, `/mcp/admin`). If the org does not exist at the first login,
that user creates it and owns it. **If it is unset, every user is a server
admin**, and a production server logs a warning at boot.

Both ingress annotation maps are read when an Ingress is created. Sandboxes
booted before a change keep their old Ingress until a pause and resume
re-applies it.

### Operational keys (editable by server admins)

| Key | Env var (locks the key) | Default |
|-----|-------------------------|---------|
| `sandbox.defaultImage` | `ATELIER_DEFAULT_IMAGE` | `dev-base` |
| `sandbox.agentImage` | `ATELIER_AGENT_IMAGE` | `ghcr.io/konfeature/sandbox-agent:<release>` |
| `sandbox.defaultVcpus` | `ATELIER_DEFAULT_VCPUS` | `2` |
| `sandbox.defaultMemoryMb` | `ATELIER_DEFAULT_MEMORY_MB` | `4096` |
| `kubernetes.defaultVolumeSize` | `ATELIER_K8S_DEFAULT_VOLUME_SIZE` | `10Gi` |
| `jobs.concurrency` | `ATELIER_JOBS_CONCURRENCY` | `4` (pooled build jobs at once) |
| `prebuild.gitTracking` | `ATELIER_PREBUILD_GIT_TRACKING` | `true` |
| `prebuild.pruneKeep` | `ATELIER_PREBUILD_PRUNE_KEEP` | `3` (superseded snapshots kept per recipe; the newest is always kept) |
| `prebuild.warmPoolIdleDays` | `ATELIER_PREBUILD_WARM_POOL_IDLE_DAYS` | `7` (a prebuild's [warm pool](architecture.md#warm-pools) stays filled while the prebuild was spawned, or its pool set, within this many days; then it empties until the next spawn) |
| `prebuild.warmPoolMaxTotal` | `ATELIER_PREBUILD_WARM_POOL_MAX_TOTAL` | `4` (most warm sandboxes server-wide, every prebuild together; each holds a sandbox's CPU and memory; `0` turns warm pools off) |
| `prebuild.warmPoolDeclaredMax` | `ATELIER_PREBUILD_WARM_POOL_DECLARED_MAX` | `1` (most warm sandboxes a prebuild keeps when its creator, not a server admin, declared `warmPool`; a server admin's pool is not capped and comes first under `prebuild.warmPoolMaxTotal`) |
| `snapshot.manualKeep` | `ATELIER_SNAPSHOT_MANUAL_KEEP` | `5` (manual snapshots kept per sandbox, never one something boots from) |
| `toolbox.refreshKeep` | `ATELIER_TOOLBOX_REFRESH_KEEP` | `3` (versions saved by a toolbox refresh kept per toolbox; the pinned one is always kept) |
| `sandbox.idle.*` | `ATELIER_IDLE_*` | see [Pause idle sandboxes](#pause-idle-sandboxes) |
| `domain.ssh.alias` | `ATELIER_SSH_ALIAS` | `atelier` (the SSH `Host` alias, see [Name the SSH alias](#name-the-ssh-alias)) |

Env booleans accept `true`, `false`, `1` and `0`.

### Removed keys

A config file that still sets a removed key fails at startup. Delete it. Removed env vars are ignored without an error.

| Removed | Why |
|---------|-----|
| `ports.terminal`, `ATELIER_TERMINAL_PORT` | Terminals use the attach port |
| `domain.ssh.gateway`, `ATELIER_SSH_GATEWAY` | Only the in-server gateway remains |
| `storage.provider`, `ATELIER_STORAGE_PROVIDER` | One volume backend per runtime backend |
| `domain.tls`, `server.maxSandboxes`, `server.maxActiveTasks`, `kubernetes.systemNamespace`, `sandbox.git` | Never read by the server |
| `ATELIER_MCP_TOKEN`, `ATELIER_CLIPROXY_URL`, `ATELIER_CLIPROXY_API_KEY`, `ATELIER_INTEGRATION_*` | MCP authenticates with API keys and JWTs; CLIProxy and integrations are gone |

`ATELIER_SERVER_MODE=mock` and `runtime.backend: "local"` no longer exist.

## Other environment variables

| Variable | Description |
|----------|-------------|
| `ATELIER_CONFIG` | Config file path |
| `SANDBOX_SECRETS_KEY` | Encrypts secrets and stored GitHub tokens at rest. **Required in production**: the server refuses to start without it. Local mode warns and uses a public dev key. |
| `ATELIER_GITHUB_TOKEN` | Local mode: a GitHub token for private repo access and repo discovery |
| `DATA_DIR` | SQLite database and the log directory (`DATA_DIR/logs`) |
| `MIGRATIONS_DIR` | Drizzle migrations folder (set in the image) |
| `ATELIER_SEEDS_DIR` | Base-image seed contexts (set in the image) |
| `LOG_LEVEL` | Pino log level |
| `ATELIER_COORDINATOR_*` | The model that follows projects, see [Coordinator model](#coordinator-model) |

In production the server also writes `DATA_DIR/logs/server.log`, rotated at
20 MiB with two older files kept.

## Coordinator model

The server calls a model itself to follow every project: the coordinator. It is
set by environment variables only: not in the config file, not in the console,
and not as an org secret (any member's sandbox could read one). With none of
them set, one agent works on each project with nothing following it. Setting
only some of the first four fails at startup.

Each project has an autonomy level, `medium` by default, changeable at any
time:

| Level | The coordinator |
|-------|-----------------|
| `low` | Shows a plan before any code (without a repository, or without a model, the agent is told to propose first) |
| `medium` | Asks for the real decisions |
| `high` | Decides what can be undone and puts its first plan in force itself when it has checks and adds no repository |

At every level, merging, deploying, deleting, secrets and access stay yours, and
no pull request is opened until you ask for one.

| Variable | Value |
|----------|-------|
| `ATELIER_COORDINATOR_BASE_URL` | API base URL. Without `/v1` for `anthropic-messages`, with it for the OpenAI types |
| `ATELIER_COORDINATOR_API` | `anthropic-messages`, `openai-completions` or `openai-responses` |
| `ATELIER_COORDINATOR_MODEL` | Model id |
| `ATELIER_COORDINATOR_API_KEY` | API key |
| `ATELIER_COORDINATOR_PRICE_INPUT`, `_OUTPUT`, `_CACHE_READ`, `_CACHE_WRITE` | Optional, all four or none: dollars per million tokens. Without them the cost of a run is unknown and a budget can't count it: a project with a budget then stops after 40 runs in a row without a word from a person or a new round |

## MCP access

Agents authenticate to `/mcp` and `/mcp/admin` with `Authorization: Bearer`
and an `atl_` API key (Settings > API Keys), an `ato_` OAuth access token or a
session token. There is no shared MCP token. `/mcp/admin` admits server admins
only. A key or OAuth grant with the `mcp` scope works on `/mcp` only. The tools
are listed in the [README](../README.md#mcp).

MCP clients that take a URL sign in with OAuth, no key to copy: the 401 of
`/mcp` points them at Atelier's authorization server, which is on the same
origin and needs no configuration. The issuer is `domain.dashboard`. Grants are
listed and revoked in Settings > Connected apps. See [OAuth](oauth.md).
Behind a proxy other than the bundled nginx, forward `/oauth` and the two
`/.well-known/oauth-*` documents to the server, and have it append the
address it saw to `X-Forwarded-For` (the registration and authorize limits
count the right-most public entry; see [OAuth](oauth.md#security-notes)).

An agent shared by several people should use a
[service account](service-accounts.md), not a person's key: it then owns its
sandboxes and pushes with its own GitHub credential. Service accounts can be
declared in the config file (`serviceAccounts`, secrets from env vars).

## Resulting URL patterns

| Service | URL |
|---------|-----|
| Console | `{domain.dashboard}` |
| Tool or port | `{name}-{id}.{baseDomain}` (for example `sandbox-{id}` for VS Code, `browser-{id}`, `dev-{name}-{id}`) |

## Base images

Base images are seed builds (`dev-base`, `dev-cloud`, `dev-rust`,
`dev-browser`, `dev-security`, `dev-security-full`, `sandbox-agent`) or
registered external refs. `dev-security` is the base for security sandboxes:
Docker Engine (data root `/data/docker`, socket group `dev`, and
`atelier-dockerd`, which sizes its bridges to the pod's MTU and moves the
sandbox's processes into a child cgroup, so `docker run --memory` and
`--cpus` work under cgroup v2) and OS-level
tools such as nmap, tcpdump, gdb, sqlmap, pwntools and impacket.
`dev-security-full` extends it with the heavy opt-in tooling: hashcat (plus a
CPU OpenCL runtime), a JRE and apktool, and mitmproxy. Neither grants sudo or
starts a daemon: the `security` toolbox suggestion adds sudo, runs
`atelier-dockerd` and makes the sandbox privileged, which dockerd needs. Custom Dockerfile and zip builds were
removed. A server admin builds a seed from Library > Images, or
`infra/k8s/deploy.sh` bootstraps them. With `imageBuilder.kind=docker`
(local mode) the server builds into the host daemon. With `kind=buildkit` an
`endpoint` is required, and a build runs as a one-shot Job that talks to that
daemon.

## Recipes

### Use a different OCI registry

Set `kubernetes.registryUrl` (in `infra/k8s/30-config.yaml`) to the registry's
`host:port`, with no scheme. A plain-HTTP registry must also be a mirror in
the node's `/etc/rancher/k3s/registries.yaml`.

### Keep sandboxes off the image registry

Toolsets are the only registry content a sandbox needs: it pulls them at boot
and pushes them on a build, refresh or capture. Base images are pulled by the
node, and image builds and checks run from the server. So a sandbox should
not reach the image registry at all:

1. Apply `infra/k8s/55-toolset-registry.yaml` (an nginx that passes
   `toolsets/` repositories only), with its upstream set to your registry.
2. Set `kubernetes.toolsetRegistryUrl` to its Service
   (`atelier-v2-toolsets.atelier-v2-system.svc:5000`) and roll the server.
   Stored toolset refs carry no host, so existing sandboxes and toolboxes pull
   through the proxy from their next boot.
3. Then make the registry refuse the sandboxes namespace (its own
   NetworkPolicy). Blobs already on a sandbox's disk are never pulled again.

Empty, the key falls back to `kubernetes.registryUrl`; with both empty (local
Docker mode) toolset refs stay bare local references.

### Allow internet-only sandboxes

A spec (or a toolbox, merged at spawn) with `security.egress: "internet"`
gets the pod label `atelier.dev/egress: internet`, and `security.privileged`
a privileged container (still inside its Kata VM). The label only means
something while a NetworkPolicy selects it, so the server reads the policy
named by `kubernetes.internetEgressPolicy` before creating such a pod and
refuses the boot while it is missing. Apply
`infra/k8s/86-sandbox-egress.yaml` after replacing its `NODE_PUBLIC_IP` token
with the node's public IP, and give the server `get` on `networkpolicies`
(`infra/k8s/10-rbac.yaml`). Set the key only if your policy has another name.
`kubernetes.toolsetRegistryUrl` must point at the toolset proxy (see
[Keep sandboxes off the image registry](#keep-sandboxes-off-the-image-registry)):
the policy lets these pods reach the proxy and nothing else of the cluster
(10/8 is excluded), so with the image registry's URL their toolsets fail to
materialize. The Docker backend refuses `egress: "internet"`. The policy
trusts pod source addresses, which root in the guest controls: see
[Privileged Sandboxes Need Source Checks on the Node](constraints.md#privileged-sandboxes-need-source-checks-on-the-node).

### Pause idle sandboxes

The server pauses running sandboxes nobody uses (design:
[idle-autopause.md](idle-autopause.md)). The keys are operational: edit them
on Settings > Config, or pin them with their env var.

| Key | Env var | Default |
|-----|---------|---------|
| `sandbox.idle.mode` (`off`/`observe`/`enforce`) | `ATELIER_IDLE_MODE` | `observe` |
| `sandbox.idle.minutes` | `ATELIER_IDLE_MINUTES` | `120` |
| `sandbox.idle.network` | `ATELIER_IDLE_NETWORK` | `true` |
| `sandbox.idle.networkMinBytesPerMinute` | `ATELIER_IDLE_NETWORK_MIN_BYTES` | `65536` |
| `sandbox.idle.files` | `ATELIER_IDLE_FILES` | `true` |
| `sandbox.idle.cpu` | `ATELIER_IDLE_CPU` | `false` |
| `sandbox.idle.cpuMinMillicores` | `ATELIER_IDLE_CPU_MIN_MILLICORES` | `250` |
| `sandbox.idle.maxKeepAwakeHours` | `ATELIER_IDLE_MAX_KEEP_AWAKE_HOURS` | `24` |
| `sandbox.idle.destroyPausedDays` | `ATELIER_IDLE_DESTROY_PAUSED_DAYS` | `0` |

`destroyPausedDays` destroys a service account's sandbox once it has been
paused that many days (`0`: never; a person's sandbox is never destroyed).

Start in `observe`: every sandbox page shows when it would be paused and its
traffic per minute, so you can check the byte threshold against real idle tabs
before switching to `enforce`. Network and file signals need an agent that
serves `GET /activity`; a sandbox with an older agent is never paused while
those signals count. A paused sandbox wakes on access, see
[idle-autopause.md](idle-autopause.md#8-auto-resume).

### Name the SSH alias

Settings > SSH keys gives each person a setup script. It writes a `Host`
alias in its own folder, `~/.ssh/<alias>/` (key, `known_hosts`, `config`),
and adds one `Include ~/.ssh/<alias>/config` line at the top of
`~/.ssh/config`. People then connect with `ssh <sandbox-id>@<alias>`, and a
sandbox's Connect card, VS Code and Cursor links use the same alias.

The alias is `domain.ssh.alias`, `atelier` by default, editable on
Settings > Config. Someone who uses two Atelier servers needs a different
alias on each (`atelier-work`, `atelier-home`): with the same alias, the
second setup would overwrite the first. Letters, digits, `.`, `_` and `-`
only, starting with a letter or digit, at most 63 characters.

After a change, people run the setup again (Settings > SSH keys > Setup on
their key). It writes the new folder and `Include` and leaves the old ones
in place, so the old alias keeps working until they delete
`~/.ssh/<old-alias>/` and its `Include` line.

### Enable prebuilds with TopoLVM

Create a `VolumeSnapshotClass` for the `topolvm.io` driver (see
[Setup > Storage and snapshots](setup.md#5-storage-and-snapshots-optional--required-for-prebuilds)),
then reference it and a Block-capable TopoLVM StorageClass:

```jsonc
// infra/k8s/30-config.yaml
{
  "kubernetes": {
    "storageClass": "topolvm-provisioner",
    "volumeSnapshotClass": "atelier-snapshots"
  }
}
```
