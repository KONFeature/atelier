# Critical Constraints

Things that will break the system if ignored.

## Bun vs Node.js Runtimes

| Component | Runtime | Why |
|-----------|---------|-----|
| Server API | **Bun** | Performance, native Elysia |
| Console | **Vite/Browser** | React SPA, static deploy (nginx) |
| Sandbox Agent | **Rust (Tokio)** | Static musl binary — Bun crashes (SIGILL) inside Kata VMs due to AVX instruction issues |

```bash
# Agent build - Rust compile for Linux (apps/agent)
cargo build --release --target x86_64-unknown-linux-musl
```

## KVM Is Mandatory

Kata Containers needs `/dev/kvm` on the host. Standard cloud VMs without nested virtualization will not run sandboxes — use bare metal. If sandbox pods stay in `ContainerCreating`, check that the RuntimeClass named by `kubernetes.runtimeClass` exists (`kata-atelier-clh-rs` in the shipped config) and `/dev/kvm` is present. If they stay `Pending`, the node may be missing the `kata-deploy.katacontainers.io/default=true` label the RuntimeClass selects on.

## Sandbox Memory: the Pod Limit Must Bound the Whole VM

The host charges a sandbox VM's guest RAM to the pod's memory cgroup, so if guest RAM + VMM overhead exceeds `limits.memory` + RuntimeClass overhead, the host OOM-kills the **whole VM** once the guest fills its RAM with page cache, which a build always does eventually. The pod restarts and in-flight work is lost; prebuild pods died this way on hetzner-atelier.

- **Go runtime (`kata-atelier-clh`)**: guest RAM = limit + `default_memory` (2 GiB), always larger than the cgroup. Cannot be made safe by tuning the pod.
- **runtime-rs (`kata-atelier-clh-rs`)**: guest RAM = limit (static sizing). A runaway process hits the guest OOM killer instead, and the VM survives. This holds only with all three of: `block_device_cache_direct = true` in the runtime drop-in, a 384Mi RuntimeClass overhead, and a thin-pool backing device that doesn't charge buffered host page cache to pods (on hetzner-atelier, the loop device must be attached with `losetup --direct-io=on`). See `infra/k8s/kata-atelier-values.yaml`.
- `spec.resources.memoryMb` is therefore the guest's entire RAM under runtime-rs: size it for the workload, including page cache.
- **The rootfs isn't covered**: it is virtio-fs, and virtiofsd runs in the pod's cgroup, so what it writes is charged to the pod on top of the guest's RAM, with only the RuntimeClass overhead to absorb it. `sandbox-boot.sh` therefore puts `/tmp` on the workspace disk (`/data/tmp`, emptied at each boot). Keep other heavy writes under `/home/dev`, `/tmp` or `/data`.

Diagnose with `dmesg -T | grep "Killed process"` on the node (the victim is `cloud-hyperviso`), or `oom_kill` in the pod cgroup's `memory.events`.

**AMD nodes (runtime-rs only)**: if every VM start fails with `SEV not supported`, the host has `kvm_amd sev=Y` without usable SEV (e.g. Ryzen). Set `options kvm_amd sev=0` in `/etc/modprobe.d/` and reload `kvm_amd` with no VMs running, or reboot.

## Prebuilds Require CSI Snapshots

Prebuilds need a CSI driver with VolumeSnapshot support (e.g. TopoLVM) **and** the CSI snapshot controller. Without them, the server disables prebuilds automatically at startup — sandboxes still work, they just boot the slow path (clone + init every time).

## OpenCode Config Is Read Once

OpenCode reads `~/.config/opencode/opencode.json` (plugins and provider config) at bootstrap and never re-reads it. Spec files, including toolbox `files`, are written before processes start, and that order must not change: opencode must not start before its config lands.

## Cloudflare

If using Cloudflare, disable Rocket Loader — it breaks WebSocket connections used by code-server and the terminal.

## Cleanup Is Label-Based

Sandbox destruction deletes everything labeled `atelier.dev/sandbox={id}` (pods, services, configmaps, PVCs, ingresses, volumesnapshots). Any manually created resource for a sandbox **must** carry this label or it leaks.

## Toolsets Are Content-Addressed, Not Shared-PVC

code-server, opencode, and any org toolbox are built as content-addressed toolset artifacts (`toolsets/{name}@{digest}`), pushed to Zot, and materialized into the overlay home by the in-pod agent before the primary process starts. There is no shared `ReadOnlyMany` PVC or populate Job (the former `shared-binaries` mount, removed) — a missing toolset means materialize fails for that sandbox, not a global outage.

## Local Mode Needs Linux or OrbStack

`docker-compose.local.yml` runs the server and console with host networking,
and the Docker backend dials sandboxes at `127.0.0.1:<published port>`. On
Docker Desktop the "host" is its VM, so those dials fail. Local mode bypasses
auth and has no VM isolation: sandboxes are Docker containers, and the SSH
gateway does not start. There is no mock mode: `ATELIER_SERVER_MODE` is
`production` or `local`.

For development, `bun run --filter @atelier/server dev` runs local mode with
the Docker backend and needs a running Docker daemon.

## The Agent Needs Its Token

The in-pod agent rejects every HTTP route except `GET /health`, and its
WebSocket listener, without `Authorization: Bearer <AGENT_PASSWORD>` (a
`?token=` query works for WebSockets). The server and agent image must be
rolled together: an old agent ignores the token and still serves a dead
terminal port, and a new server dials terminals on the attach port. Terminal
traffic uses the attach port (9997); there is no 7681.

## Sandbox Pods Are Default-Deny

`infra/k8s/85-network-policy.yaml` allows ingress to sandbox pods only from the
Atelier server and from Traefik in `kube-system`. If your ingress controller
runs elsewhere or is labelled differently, tool URLs time out until you edit
both selectors in that file. Egress is open, except for internet-only
sandboxes (below).

## Internet-Only Sandboxes Need Their NetworkPolicy

A spec with `security.egress: "internet"` boots only while the NetworkPolicy
named by `kubernetes.internetEgressPolicy` (default `sandbox-egress-internet`,
`infra/k8s/86-sandbox-egress.yaml`) exists in the sandboxes namespace, and the
server can read it (`get` on `networkpolicies`, `infra/k8s/10-rbac.yaml`).
Otherwise a create or resume fails before it creates any resource. A fork
fails later: it snapshots the source first and only the copy's boot runs the
check, so a refused copy ends in `error` holding that VolumeSnapshot (labelled
with the copy, swept when it is destroyed). The file ships with a
`NODE_PUBLIC_IP` token: replace it with the node's public IP before applying,
or the node's own ports stay reachable. The Docker backend
refuses internet-only specs outright: it cannot restrict egress.

## Privileged Sandboxes Need Source Checks on the Node

NetworkPolicies match IPv4 traffic by its source address, and root in a
guest owns its NIC (the security toolbox gives the agent sudo, and a
privileged sandbox has `NET_ADMIN`). It can send IPv6, which no policy
filters (on hetzner-atelier the node's sshd answered over IPv6 link-local),
or take another pod's IPv4 and MAC, so its traffic matches no sandbox
policy: `sandbox-egress-internet` and the registry lock both trust source
addresses, and flannel's bridge checks none. The node must drop IPv6 from
pod ports and accept from each pod port only its own pod's IPv4 and MAC, ARP
included: on hetzner-atelier, infra-core's `pod-network-guard` DaemonSet (an
nftables `bridge` table on `cni0`) once it enforces. A CNI that checks pod
source addresses itself does the same. The server cannot see whether this
holds, so it does not refuse privileged sandboxes without it.

## Sandboxes Must Not Reach the Image Registry

Point `kubernetes.toolsetRegistryUrl` at the toolsets-only proxy
(`infra/k8s/55-toolset-registry.yaml`) and make the registry refuse the
sandboxes namespace, in that order: the server first, so toolset pulls and
pushes already go through the proxy when the registry starts refusing. A
sandbox that reaches the registry directly can overwrite base images. The
node's image pulls are not affected (k3s always accepts traffic from the local
node).

## Nothing in a Sandbox Calls the Kubernetes API

Sandbox pods mount no service-account token and get no service links, and
image build Job pods mount no token. Software that needs the API from inside a
sandbox (an in-cluster `kubectl`) has no credentials; the API is for the
server only.

## Previews Are Public

A prebuild's dev-server ports skip forward-auth, so their URLs work without an
Atelier login. They carry the `atelier-wake` middleware, which resumes a
paused sandbox without asking who you are. Do not put anything private behind
a prebuild dev-server port.

## TUI Warp Phantom-Instance (Upstream Bug)

Warping a local OpenCode TUI session into an Atelier sandbox lands on an empty/phantom instance. Use the console (or SSH/VSCode-Remote) instead.

Cause: the TUI configures `@opencode-ai/sdk` with `directory = process.cwd()` (the user's local Mac path). The SDK injects `?directory=<local cwd>` into every GET. After proxy, the remote opencode's `WorkspaceRoutingMiddleware.defaultDirectory()` reads `?directory` first — a path that doesn't exist on the VM — and bootstraps a phantom instance disconnected from the real repo clone at `/home/dev/<repo>`.

The console is unaffected: it constructs the SDK without a `directory` config, so the remote falls back to its own `process.cwd()` (`/home/dev`).
