# Architecture

> K8s + Kata Containers orchestrator built as a Bun monorepo

## Technology Stack

### Application Layer

| Component | Technology | Purpose |
|-----------|------------|---------|
| Runtime | **Bun** | JS/TS runtime, bundler, package manager |
| Monorepo | **Bun Workspaces** | Workspace management |
| API Framework | **ElysiaJS** | Type-safe HTTP server |
| Frontend | **React** + **TanStack Router/Query** | Console SPA |
| Frontend Build | **Vite** | Dev server and bundling |
| Styling | **Tailwind CSS** + **shadcn/ui** | UI components |
| Validation | **TypeBox** | Runtime validation (Elysia native) |

### Infrastructure Layer

| Component | Technology | Purpose |
|-----------|------------|---------|
| Isolation | **Kata Containers** (Cloud Hypervisor) | VM-level sandbox isolation via K8s pods |
| Orchestration | **k3s** | Lightweight Kubernetes distribution |
| Storage | **TopoLVM** (CSI) | LVM thin provisioning, PVC snapshots |
| Reverse Proxy | **Traefik** (k3s built-in) + **K8s Ingress** | Dynamic routing, HTTPS |
| TLS | **cert-manager** (Cloudflare DNS-01) | Wildcard certificates |
| Base Image Builds | **BuildKit** (`buildctl`, in-cluster) | Seed image builds against a shared buildkitd (`imageBuilder.endpoint`, required for `kind=buildkit`); local mode builds seeds with the host Docker daemon |
| Toolset Builds | **In-pod agent** | Content-addressed toolset artifacts (opencode, code-server, org toolboxes), built in a throwaway sandbox, pushed to Zot |
| Registry | **Zot** | Lightweight OCI registry for base images + toolsets |
| Database | **SQLite** (Drizzle ORM) | Sandbox, control-plane, and session state |

Base images are built in-cluster by the server's image builder from the
embedded seeds (`apps/server/src/runtime/registry/seeds/`), triggered from the
console (server admins only); `infra/k8s/deploy.sh` can also bootstrap them
out-of-band. Custom Dockerfile and zip builds do not exist: a base image is a
seed build or a registered external ref.

---

## Monorepo Structure

```
atelier/
├── apps/
│   ├── server/           # Server (ElysiaJS): runtime, control, sessions,
│   │                     #   harnesses, config, api (+ api/app, api/mcp)
│   ├── console/          # Web GUI (React + Vite)
│   └── agent/            # In-pod agent (Rust, no AVX dependency)
├── packages/
│   └── spec/             # @atelier/spec: SandboxSpec and shared wire types
├── infra/
│   ├── k8s/              # Server + console manifests (the deploy)
│   └── nginx/            # Console nginx config (console.conf)
├── docker-compose.local.yml  # Local mode launcher
└── scripts/
    └── bump-version.ts   # Release version bump
```

The config schema and loader live in `apps/server/src/config/`. Harness
definitions (opencode, pi) and the spec merge live in
`apps/server/src/harnesses/`.

---

## Core Concepts

### Sandbox Lifecycle

| Status | Meaning |
|--------|---------|
| `creating` | Volume and pod booting, agent config and files being applied |
| `running` | Operational |
| `paused` | Pod deleted, volume kept (the Service and Ingresses stay so a request can wake it) |
| `stopped` | Pod terminated, volume preserved |
| `error` | Failed to start or crashed; resumable |

Create, fork, pause, resume, snapshot and destroy run as jobs in the job feed
(`GET /v1/jobs`, SSE at `/v1/jobs/events`), whether they come from HTTP or
MCP. A caller sees the jobs they started, the jobs on sandboxes they can
access, and, as a server admin, all of them. The orchestration lives in `api/app/sandbox-ops.ts`; the mechanism stays
in `runtime/`.

**Pause and resume.** `pause()` syncs, snapshots, records the pause snapshot
and deletes the pod. `resume()` reuses the live volume when it still exists,
else clones from the pause snapshot, else falls back to the sandbox's stored
boot image. After a successful resume the previous pause snapshot is deleted;
a failed resume keeps it. `error` records are resumable too.

**Boot image.** `sandboxes.image` records the image a sandbox booted from, so
snapshots, resume and forks do not re-resolve the source. `bootedFrom`
(`ref`, `kind`, `image`, repo heads, build time) on the sandbox state shows
which prebuild, snapshot or image it started from.

**Snapshots.** Each snapshot has a kind: `prebuild`, `pause`, `fork` or
`manual`. `snapshot.manualKeep` (default 5) keeps the newest manual snapshots
per sandbox and never deletes one another sandbox boots from. Resume keeps a
pause snapshot another sandbox boots from. Destroying a sandbox re-owns
snapshots that other sandboxes still boot from before it sweeps its own, and
is refused (409) while a prebuild is chained on one of its snapshots.

**Live changes.** Adding a port (`POST /v1/sandboxes/:id/ports`, MCP
`expose_port`) needs a running sandbox and runs under the per-sandbox
operation lock. A sandbox's env is set at boot (create, resume, fork) and
cannot be patched while it runs: a variable for one command goes in `exec`'s
`env`. `reconcileOnStartup()`
marks zombie `creating` and pod-less `running` records as `error` at boot.

**Restarted compute.** The guest keeps its config on tmpfs, so a sandbox
whose pod or container restarted without the runtime (a node or host reboot)
comes back with an agent that reports `configured: false` and runs nothing.
Every minute the scheduler probes running sandboxes and gives such a one
resume's tail on the compute that is there: materialize, config, files, a
freshly pinned sshd host key, `onResume`, processes
(`RuntimeService.recoverRestarted`). A failure is logged and the sandbox
stays `running`.

### Auto-resume on access

A paused sandbox wakes when something uses it:

| Access | Path |
|--------|------|
| Tool URL with `auth: "forward"` | Traefik asks `GET /auth/forward`; a signed-in caller who can access the sandbox triggers a resume and gets 503 until it runs (403 without access) |
| Public preview URL | Traefik asks `GET /auth/wake` (middleware `atelier-wake`), which needs no login and only wakes for the sandbox's own preview hosts |
| SSH | The gateway resumes and waits up to 3 minutes |
| Operations | `exec`, files, process actions and `send_prompt` resume the sandbox (`SandboxOps.ensureRunning`, up to 120 s) |

Only `paused` wakes, not `error`. A failed wake-up has a 30 s retry cooldown,
and concurrent requests share one `sandbox-resume` job. See
[idle-autopause.md](idle-autopause.md#8-auto-resume).

### Idle auto-pause

A running sandbox nobody uses is paused after the operator's idle time
(`sandbox.idle.*` server config, default 120 min, `observe` mode first).
Activity is what a person or an agent does to it: SSH and console input,
mutating API and MCP calls, ACP turns driven through Atelier (all seen by the
server), plus network bytes above a per-minute threshold, file writes under
the home and optionally CPU (measured by the in-pod agent, `GET /activity`).
Open-but-idle connections do not count: bytes do, not sockets. A turn in
flight, a job on the sandbox or a user's bounded keep-awake hold the pause.
The reaper (`api/idle-reaper.ts`) runs every minute from `api/scheduler.ts`.
A [warm sandbox](#warm-pools) is never paused.
See [idle-autopause.md](idle-autopause.md).

### Prebuild Flow

```
Without Prebuilds (slow, ~2-5 minutes):
  Boot Pod  →  Clone Repo  →  run workspace init commands  →  Ready

With Prebuilds (fast, ~1-3 seconds):

  One-time (background):
  Boot temp Pod + PVC  →  Clone Repo  →  run init commands  →  VolumeSnapshot

  Every spawn:
  PVC from VolumeSnapshot (CoW clone)  →  Boot Pod  →  Start Services  →  Ready
```

Prebuilds run expensive initialization (git clone, dependency install, build)
**once** and snapshot the PVC as a CSI VolumeSnapshot via TopoLVM. Subsequent
sandboxes clone from this snapshot instantly via copy-on-write and boot fresh.

The prebuild key includes each repo's remote HEAD. If a HEAD cannot be
resolved, the prebuild fails with `REPO_UNREACHABLE` instead of baking on a
partial key. Spawn-time bakes and scheduled rebuilds (every 30 minutes when
`prebuild.gitTracking` is on, one job per moved recipe) run through the job
feed. If a spawn-time bake fails for a reason other than a client error or a
cancel, the spawn falls back to the recipe's newest snapshot and reports a
warning. Pruning keeps `prebuild.pruneKeep` superseded snapshots per recipe and
never deletes the newest one.

**Spawning a branch nobody baked.** A `repo` spawn (`POST /v1/sandboxes`,
MCP `create_sandbox`, the console's repo card) on a branch with no prebuild
of its own boots from another prebuild of that repo instead of baking, and
switches it to the branch (`findRepoBasePrebuild`,
`api/app/repo-setup.ts`). Any bake of the repo will do, since the switch
fetches the branch by name; the default branch's is preferred. With an
image `source` the server picks it among the bakes on that image. With a
`snapshot` source, `repo` names the branch to switch that prebuild to: the
console sends the one it picked, knowing the repo's default branch from
GitHub, which the server does not. With an inline `prebuild` whose `repos`
clone the repo (else a 400), `repo` switches that recipe's snapshot the same
way.

1. Inside the create, after `postCreate` and before any process starts
   (`RuntimeCreateOptions.beforeProcesses`, never stored in the spec, so a
   fork or resume does not run it again), a shallow fetch checks the branch
   out, tracking `origin/<branch>`. The sandbox records it in the
   `atelier.dev/checkout` annotation, which the console's list shows.
2. Once the sandbox is `running`, a `sandbox-setup` job (unpooled, on the
   sandbox, so it holds idle auto-pause) re-runs the prebuild's whole
   `build[]` as `dev` from the home, fail-fast, with live logs, then
   restarts the prebuild's dev servers that are running. The console shows it
   on the sandbox page and list, and MCP `get_sandbox` returns it as `setup`.

Every failure is a warning, never a failed spawn: a failed checkout leaves the
sandbox on the prebuild's branch (a create warning, no setup job), and a
failed step leaves the dependencies as baked (the setup job's `warnings`). The
steps run with the sandbox's env, not the prebuild's build-only `env`, which
may hold values the spawning user must not read. An explicit bake of the
branch always wins.

**Spawning a repo with no prebuild.** Without any prebuild of the repo, the
spawn bakes a one-repo prebuild of the branch, unless `repo.bake` is `false`:
then it boots the bare image and clones the repo at boot, storing nothing.
The clone (`--depth 1`, into `~/<repo name>` like a quick prebuild) runs in
the same `beforeProcesses` step and is recorded in the same annotation, so
the sandbox list and the default task cwd know the repo. `repo.setup` steps
(the console sends the detected installs) then run in the clone as a
`sandbox-setup` job. A failed clone is a create warning (the sandbox starts
without it). The console's repo card does this on "Spawn" for a repo with
no prebuild, and keeps "Prebuild & spawn" to bake first.

A prebuild can clone any number of repos and declare its projects' dev
servers as a **runtime surface in the toolbox scheme**
(`packages/spec/src/runtime-surface.ts`): `processes` + `ports` (several
for a monorepo), each process `lazy` or not. It's runtime content, not
snapshot content: it never enters the content key, so editing it never
re-bakes. It's a setting of the prebuild's *recipe* (`prebuildRecipeKey`),
shared by every snapshot of it, and only an explicit save writes it
(`POST /v1/prebuilds`, `PATCH /v1/prebuilds/:ref/surface`): a spawn
re-resolving a recipe never does, even when it bakes. Every sandbox
that boots from the prebuild gets it, layered by name at the
spawn seam (`api/spawn-surface.ts`, `SandboxOps`): the prebuild's, then
its toolboxes' (a toolbox beats a same-name prebuild entry, with a
warning), then the spec's own. A `lazy` process starts on first access
(the console's service gate).

### Warm pools

A prebuild can keep sandboxes booted ahead of any request, so a spawn of it
takes one in a second or two instead of booting (`api/app/warm-pools.ts`).

**The setting.** A warm pool belongs to the prebuild's *recipe*
(`prebuildRecipeKey`, hashed into a pool id), like its dev servers, so every
re-bake of the recipe shares it: a size (default 0, no pool) and the org its
sandboxes run in (its secrets and auto-included toolboxes). It lives in the
`prebuild_warm_pools` table, until the recipe's last snapshot is deleted. A
server admin sets it (`PUT
/v1/prebuilds/:ref/warm-pool`, `/mcp/admin` `manage_prebuilds`
`action: "warm_pool"`, the console's prebuild list; never a service
account), the org defaulting to the pool's, else the default org. The setter
must be a member of that org, since its warm sandboxes boot with the org's
secrets and toolboxes (not to set size 0, which boots nothing: any admin can
empty a pool before deleting its prebuild), and a pool whose last setter has left the org keeps
no warm sandbox. A recipe can also declare `warmPool` (runtime
content: never in the snapshot or recipe key, never stored on a snapshot):
a spawn or `POST /v1/prebuilds` saves it when the caller is the recipe's
creator or a server admin, in the pool's org while the caller is a member
of it (a creator spawning from two orgs does not flip it), else the org that
call resolved. Anyone else's value is ignored, and so is a creator's over a
pool a server admin set. A service account is never an admin here, even one
owning the default org: it declares like a creator, on its own recipes
only, and its pool is capped and ranked as a declared one. `GET /v1/prebuilds` and `manage_prebuilds` `list` show each recipe's
`warmPool`: `size`, `target`, `ready`, `booting`, and `orgId` and
`lastSpawnedAt` for a server admin or a member of that org only.

**Warm sandboxes.** The reconciler keeps `target` of them per pool: the
spec a spawn of the recipe in the pool's org would boot (`composeSpawnSpec`,
shared with `SandboxOps`), minus the owner: the recipe's current snapshot,
the org's auto-inject toolboxes, default resources. It never bakes itself: a
recipe whose snapshot went stale (a push, a base image rebuild, every repo
HEAD resolved) gets the normal `prebuild` job while `prebuild.gitTracking`
is on (at most every 15 minutes per pool, twice as long after each failed
one, up to 6 hours). Its warm sandboxes stay, claimable, while it re-bakes
(make-before-break): once the new snapshot exists the replacements boot, and
the old ones are destroyed only when the pool has its target of ready
sandboxes on it. While a repo HEAD does not resolve, the pool is kept as it
is. A warm sandbox has no owner and
carries the
`atelier.dev/warm-pool` metadata (the pool id; a caller's value is dropped),
which makes it reachable by nobody, server admins and local mode included,
so no list, `findNamed` or SSH key ever sees it. The idle reaper skips it.
Each one has a row in `warm_sandboxes`, written before its boot, with its
warm key. Boots run as `sandbox-create` jobs (unowned: admins see them), at
most 2 at once. A pool whose boot failed waits 5 minutes before the next,
twice as long after each further failure in a row (up to 2 hours), and after
5 in a row stops until its warm key changes; `warmPool.bootFailures` in the
prebuild list says so. Setting (or declaring) another size or org for a
pool clears its failed boots and re-bake backoff: set it to 0 and back to
restart a stopped pool.

**Warm key.** A hash of what a claim cannot change in a booted sandbox: the
snapshot, toolset refs, resources, processes, ports, hooks, caches, env and
files (its processes started with them) and the org. A re-bake, a toolbox
change (auto-inject set, pinned version, recipe), another default size or
dev server moves it: the stale warm sandboxes are replaced (the old ones go
when the new ones are ready, see above).

**Claim.** `SandboxOps.startCreate` first checks whether the recipe the spawn
names (an inline `prebuild`, or the prebuild its `source.snapshot` is) has a
ready warm sandbox, unless the spawn alone rules it out (another org than
the pool's, resources other than the defaults, explicit toolboxes). If so it
resolves the spawn's whole spec without baking
(10 s at most) and takes the ready warm sandbox with the same key: picked
and marked `claiming` in one synchronous step, so two spawns never take the
same one. `RuntimeService.handOver` then makes it the requester's: it
refuses a spec its boot did not make, pushes the resolved config, writes the
spec's files (the owner's git credentials included), stores the requester's
spec (owner, name, org, metadata, annotations; `$secret` refs kept) and
restarts the idle clock. The `sandbox-create` job then names the claimed
sandbox and succeeds at once, and `create_sandbox` answers its id with
`status: "running"` (once the repo is refreshed, for a `repo`: within 15 s).
A recipe that needs a bake (without a `repo`), another key or a failed
hand-over (the sandbox is destroyed) boots cold, as before, from the spec
resolved for the claim when it got that far.

A spawn with `repo` claims in three cases, all with the same checks (org,
default resources, no explicit toolboxes):

- it names its recipe (an inline `prebuild` or a `source.snapshot`) and the
  key matches;
- it names its recipe but the key misses because the repos moved past the
  recipe's snapshot (an inline recipe hashes the live repo HEADs, so after a
  push it would need a bake): it takes a ready warm sandbox of the recipe's
  pool whatever snapshot it booted from (`readySnapshot`), the spec resolved
  for that snapshot (both resolutions share the one 10 s budget). A spawn
  without `repo` still misses and bakes;
- it has an image `source` and no recipe: it resolves as a cold spawn would,
  with bake disabled (only while some pool has a ready sandbox), and claims
  when that is a stored prebuild whose recipe has a ready warm sandbox. A
  clone at boot or a bake is a miss, and the cold boot reuses that resolution.

Every such claim refreshes the requested repo in the claimed sandbox
(`prepareRepo`) before `claimWarm` dispatches the job: the requested branch
(else the clone's current one) is fetched and checked out at its head, so
`create_sandbox` answers once that is done (15 s at most, so the request stays
inside the server's idle timeout). The checkout is forced (a fresh sandbox,
build steps may have modified tracked files). Only if it switched branch or
moved HEAD does it start the `sandbox-setup` job in the background when the
recipe has build steps, as on a cold boot, or else restart the dev servers
that were running; if it changed nothing, nothing runs. The recipe's other repos stay as baked. A failed
or slower checkout is a warning on the result: the sandbox stays claimed, as
it was baked.

Hits and misses are logged with the reason. A `claiming` row that no
claim in flight holds (its hand-over and then its destroy failed) is
destroyed by the next pass, or dropped when the hand-over had stored the
claimer's spec.

**What a claim does not change.** A claimed sandbox's processes and
`postCreate`/`postStart` hooks ran at its warm boot, with no owner: no git
credentials, and the org's secret values as they were at that boot.
`handOver` writes the owner's files (git credentials included) and pushes
the config, but restarts nothing, so a long-running process keeps the warm
boot's environment. Give a warm pool only to recipes whose hooks and
processes need neither the owner's credentials nor fresh secret values. A
warm sandbox's public preview ports get their wake-only ingress at its warm
boot, like any sandbox's; their hosts carry its id, which nobody can see
until a claim hands it out.

**Triggers.** A pass runs after a setting change, a claim (the refill), a
toolbox change, a successful `prebuild`, `toolbox-refresh` or `image-build`
job, and every minute from the scheduler. A pass with no pool and no warm
sandbox returns at once, and a pool's recipe lookup (its repos'
`ls-remote`) is reused for 3 minutes: one of those jobs or a setting change
drops it sooner.

**Leak control.** A pool is only filled while its recipe was spawned
(claimed or cold) or its pool set within `prebuild.warmPoolIdleDays` (7
days); after that its warm sandboxes are destroyed until the next spawn.
A pool whose size a creator declared, not a server admin, keeps at most
`prebuild.warmPoolDeclaredMax` (1). `prebuild.warmPoolMaxTotal` (4) caps
every pool together: admin-set pools get their share first, then the
declared ones; within each, a pool keeps the warm sandboxes it has, then the
rest goes one per pool per round, and a pool with no share is not even
checked for staleness. A pool that cannot use its share in a pass (its
recipe stale, its spec unresolved, its boots backing off or stopped) keeps
only the warm sandboxes it has, and the rest of its
share goes to the next pools in the same pass. Old-snapshot warm sandboxes
kept until their replacements are ready do not count against the cap, so a
pool transiently holds more than its size while a replacement boots. Lowering it destroys the newest warm sandboxes
(never one being claimed) until they fit, not counting one already being
destroyed or due to be once its boot ends, and 0 turns warm pools off (no
claim either). A pool whose org was deleted keeps none. A warm sandbox boots from its
snapshot, so that prebuild cannot be deleted until its pool is set to 0.

**Restart.** At startup the server adopts the warm sandboxes that still run.
One that is not running any more (its boot died with the server) is
destroyed, and so is one left `claiming`, unless the hand-over had stored
its claimer's spec (it is theirs then). A sandbox with the warm metadata and
no row is destroyed too, unless it has an owner (logged and left alone). Then the pools refill.

### Toolsets (content-addressed tool delivery)

Tools like code-server, opencode, and org-defined toolboxes are **not**
baked into base images or mounted from a shared PVC. They're built once as
content-addressed artifacts (`toolsets/{name}@{digest}`), pushed to Zot, and
materialized by the in-pod agent into the overlay home before the primary
process starts (see [Constraints](constraints.md#toolsets-are-content-addressed-not-shared-pvc)).
The sandbox pulls and pushes them through `kubernetes.toolsetRegistryUrl`
(on a cluster, the toolsets-only proxy described under
[Network Architecture](#network-architecture)), which defaults to
`kubernetes.registryUrl`. Stored refs carry no host; the server adds it at
each boot.
Org toolboxes build to `toolsets/tb/<toolboxId>`; see
[toolbox-versions.md](toolbox-versions.md).

A snapshot's upper layer can hide a toolset. overlayfs marks a directory
opaque when it is created in the upper while no lower has it, and a
prebuild bakes with no toolset. Two guards: dev-base ships the usual
toolset parents (`~/.local/{bin,lib,share,state}`, `~/.config`,
`~/.pi/agent`) empty in `/home/skel`, so they always merge. Before each
materialize, the server also clears the flag on every declared toolset path
and the directories above it (`runtime/unhide-toolset-dirs.ts`).

### Orgs, roles and secrets

- **Roles.** An org member is an `owner` or a `member`. Any member can create
  and edit the org's toolboxes; owners manage members, rename or delete the
  org and write secrets.
- **Default org.** `auth.defaultOrg` (env `ATELIER_DEFAULT_ORG`) names the team
  org. Every user who passes the GitHub gate joins it as `member` on first
  login, and it is the default spawn org. Its owners are the server admins.
  If the org does not exist yet, the first user to log in creates it and owns
  it. Production refuses to start without `defaultOrg`; in local mode everyone is
  an admin.
- **Secrets.** Specs store `{"$secret": "NAME"}` references. Secrets resolve in
  the sandbox's org, and git credentials are rebuilt from the owner's current
  GitHub token, at every boot (create, resume, fork). A rotated secret applies
  on the next boot, and a secret deleted after creation makes a resume fail.
  Running sandboxes get the owner's new token too: every 5 minutes, and right
  after the owner signs in (`api/git-credential-refresh.ts`).
  Secret values and the GitHub token are AES-256-GCM encrypted at rest with
  `SANDBOX_SECRETS_KEY`, which production requires at startup.
- **Sessions.** A console session (the `sandbox_token` JWT, 7 days) lives only
  while Atelier holds the person's GitHub token. `/auth/me` asks GitHub at
  most every 5 minutes whether it still works, and a repo-browser call that
  GitHub answers 401 counts too: a revoked token is dropped, the session ends
  everywhere, and the console shows the login page with the reason
  (`control/github-token-validator.ts`).
- **Ownership transfer.** Secrets and toolboxes move between orgs by org id
  (`/api/transfers`).

---

## Network Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                      k3s Cluster Network                        │
│                                                                 │
│  ┌──────────────┐                                               │
│  │   eth0       │◄── Public IP                                  │
│  │   (WAN)      │                                               │
│  └──────┬───────┘                                               │
│         │                                                       │
│         │ Traefik (:443, TLS) → K8s Ingress                     │
│         │                                                       │
│  ┌──────▼───────┐                                               │
│  │  K8s Service │◄── 10.43.x.x (ClusterIP)                     │
│  │   + Ingress  │                                               │
│  └──────┬───────┘                                               │
│         │                                                       │
│    ┌────┴────┬────────┬────────┐                                │
│    │         │        │        │                                │
│ ┌──▼───┐ ┌──▼───┐ ┌──▼───┐ ┌──▼───┐                           │
│ │Pod 1 │ │Pod 2 │ │Pod 3 │ │Pod n │  Kata sandbox pods        │
│ │10.42 │ │10.42 │ │10.42 │ │10.42 │  (kata-atelier-clh-rs)    │
│ └──────┘ └──────┘ └──────┘ └──────┘                            │
└─────────────────────────────────────────────────────────────────┘

External traffic:
  Internet → Traefik (:443) → K8s Ingress → Service → Pod:port
```

**Isolation between sandboxes.** `infra/k8s/85-network-policy.yaml` makes the
sandbox namespace default-deny for ingress, then allows the Atelier server pod
and the ingress controller (Traefik in `kube-system`). A sandbox cannot reach
another sandbox's agent, sshd or tool ports. The agent also requires a
per-sandbox bearer token (see below), so the network policy is the first line
and the token the second.

**Kubernetes API.** Sandbox pods run with `automountServiceAccountToken:
false` and `enableServiceLinks: false`: nothing in the guest (the agent,
`sandbox-boot.sh`, the seed images) calls the API, so there is no token to
steal and no `<SVC>_SERVICE_HOST` list of the namespace's Services. Image
build Job pods (busybox unpack, `buildctl` to buildkitd) get no token either.

**Registry.** Sandboxes never talk to Zot. They pull and push toolsets
through `atelier-v2-toolsets` (`infra/k8s/55-toolset-registry.yaml`, the
config's `kubernetes.toolsetRegistryUrl`), an nginx that passes `toolsets/`
repositories only: pull and push, no other repository, no delete, no
cross-repository blob mount, no catalog. Its NetworkPolicy admits the
sandboxes namespace only, and Zot's own policy refuses that namespace, so no
sandbox can read or overwrite a base image. Base images, image builds and the
server's image checks keep `kubernetes.registryUrl`: the node's containerd
and the server reach Zot directly.

**Egress.** A normal sandbox has open egress (it pulls packages, clones
repos, calls APIs, and can reach the cluster's Services). A sandbox whose spec
sets `security.egress: "internet"` (the security toolbox: privileged, Docker
inside) carries the pod label `atelier.dev/egress: internet`, never in the
Service selector. The `sandbox-egress-internet` NetworkPolicy
(`infra/k8s/86-sandbox-egress.yaml`) limits such a pod to DNS, the toolset
proxy and the public internet on every port: no pod or Service range, no
private, CGNAT, link-local or multicast range, and not the node's public IP,
whose hairpin reaches the ingress controller (CLIProxy included), the kube
API and the kubelet. Before creating such a pod the server reads that policy
(`kubernetes.internetEgressPolicy`, `runtime/kube/internet-egress-policy.ts`)
and refuses the boot, creating nothing, when it is missing or unreadable; a
policy it has seen is trusted for a minute. `security.privileged` runs the
container privileged inside its VM (`runAsUser: 0, privileged: true`; other
sandboxes keep `runAsUser: 0` plus `SYS_ADMIN`). kata-deploy sets
`privileged_without_host_devices`, so no host device reaches the guest.
NetworkPolicies trust a pod's source IPv4, which root in the guest controls,
so the node drops pod IPv6 and spoofed addresses on the pod bridge
(infra-core's `pod-network-guard`, see
[constraints](constraints.md#privileged-sandboxes-need-source-checks-on-the-node)).
The Docker backend refuses `egress: "internet"` (it cannot restrict a
container's egress); its containers are already privileged.

---

## K8s Ingress Routing

```
┌─────────────────────────────────────────────────────────────────┐
│                     K8s Ingress                                 │
│                                                                 │
│  Static Routes (infra/k8s-managed Ingress):                  │
│  └── {domain.dashboard}                                         │
│      ├── /v1/*, /api/*, /sessions/*, /auth/*, /health, /mcp*,   │
│      │   /oauth/*, /.well-known/oauth-*, /swagger*              │
│      │   → server container, same pod, :4000                    │
│      └── * → console container, same pod, :8080 (nginx)        │
│                                                                 │
│  Dynamic Routes (K8s Ingress, created by the server):           │
│  ├── sandbox-{id}.{DOMAIN}    → svc/sandbox-{id}:8080 (VSCode) │
│  ├── opencode-{id}.{DOMAIN}   → svc/sandbox-{id}:3000 (OC)     │
│  ├── dev-{name}-{id}.{DOMAIN} → svc/sandbox-{id}:3001 (Dev)    │
│  └── browser-{id}.{DOMAIN}    → svc/sandbox-{id}:6080 (Kasm)   │
│                                                                 │
│  Features:                                                      │
│  ├── Wildcard TLS via cert-manager (Cloudflare DNS-01)          │
│  └── Host-based routing via K8s Ingress resources               │
└─────────────────────────────────────────────────────────────────┘
```

Server and console run as two containers in **one pod** (same origin, so the
`sandbox_token` cookie and WS/SSE need no CORS) — see
`infra/k8s/50-deployment.yaml`.

---

## Kata Sandbox Pod Anatomy

```
┌─────────────────────────────────────────────────────────────────┐
│                    Kata Sandbox Pod                              │
│                    (runtimeClassName: kata-atelier-clh-rs)       │
│                                                                 │
│  Resources (configurable per sandbox):                          │
│  ├── CPU: 500m-2000m (requests/limits)                          │
│  ├── RAM: 1Gi-4Gi (requests/limits)                             │
│  └── Boot time: ~1-2s (Cloud Hypervisor)                        │
│                                                                 │
│  Volumes:                                                       │
│  ├── workspace-pvc → /data (CoW clone from VolumeSnapshot;      │
│  │                    /data/upper + /data/work back the overlay)│
│  ├── ssh-pipe-key   → /etc/sandbox/ssh (gateway public key)     │
│                                                                 │
│  Filesystem (/home/dev is an OVERLAY, not the PVC mount itself: │
│  skel + toolset squashfs blobs as read-only lowers, /data/upper │
│  as the writable upper — see toolset-overlay-squashfs.md):      │
│  /                                                              │
│  ├── usr/local/bin/                                             │
│  │   └── sandbox-agent      # In-pod agent binary (atelier-agent)│
│  ├── home/dev/               # Overlay-assembled at boot         │
│  │   ├── workspace/         # Project code                      │
│  │   ├── .local/, .config/  # Materialized toolset content      │
│  │   └── SANDBOX.md         # Agent skill file                  │
│  ├── etc/sandbox/                                               │
│  │   ├── sandbox-boot.sh    # Pod entrypoint                    │
│  │   └── ssh/authorized_keys # gateway public key (mounted)     │
│  └── data/                  # PVC mount: upper/work/toolsets    │
│                                                                 │
│  Services (started by sandbox-boot.sh → sandbox-agent):         │
│  ├── sandbox-agent (TCP:9998, config + processes, bearer token) │
│  ├── attach bridge (TCP:9997: process attach, ACP, terminals)   │
│  ├── code-server, opencode serve, browser stack — per spec      │
│  └── sshd (:22, reached through the server's SSH gateway)       │
└─────────────────────────────────────────────────────────────────┘
```

---

## Storage Architecture

### PVC Snapshots via TopoLVM

| Approach | Snapshot Time | Space Efficiency | K8s Native |
|----------|---------------|------------------|------------|
| **TopoLVM Thin** | **<100ms** | **Excellent (CoW)** | **✅ CSI** |
| Longhorn | ~1s | Good | ✅ |
| OpenEBS | ~1s | Good | ✅ |

### Storage Layout

```
┌─────────────────────────────────────────────────────────────────┐
│                    TopoLVM Thin Pool                             │
│                    (LVM VG on each node)                         │
│                                                                 │
│  Base Images (in Zot registry, not on disk):                    │
│  ┌──────────────────────────┐  ┌──────────────────────────┐     │
│  │ dev-base:latest          │  │ dev-cloud:latest         │     │
│  │ Debian Trixie + Node 26  │  │ dev-base + Cloud SDKs    │     │
│  └──────────────────────────┘  └──────────────────────────┘     │
│                                                                 │
│  Toolset artifacts (in Zot registry, content-addressed):        │
│  ┌──────────────────────────┐  ┌──────────────────────────┐     │
│  │ toolsets/opencode@sha256 │  │ toolsets/tb/<id>@sha256  │     │
│  └──────────────────────────┘  └──────────────────────────┘     │
│                                                                 │
│  Prebuild VolumeSnapshots (per recipe):                         │
│  ┌──────────────────────┐  ┌──────────────────────┐             │
│  │ prebuild-myproject   │  │ prebuild-backend     │             │
│  │ (snapshot of PVC +   │  │ (snapshot of PVC +   │             │
│  │  repo + init deps)   │  │  repo + init deps)   │             │
│  └──────────────────────┘  └──────────────────────┘             │
│           │                          │                          │
│           │ PVC from snapshot        │ PVC from snapshot        │
│           ▼                          ▼                          │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐              │
│  │ sandbox-abc │  │ sandbox-def │  │ sandbox-ghi │              │
│  │ (CoW, ~0 MB │  │ (CoW, ~0 MB │  │ (CoW, ~5 MB │              │
│  │  initial)   │  │  initial)   │  │  delta)     │              │
│  └─────────────┘  └─────────────┘  └─────────────┘              │
│                                                                 │
│  Only changed blocks are stored per sandbox!                    │
└─────────────────────────────────────────────────────────────────┘
```

---

## Sandbox Agent

A lightweight Rust binary (`atelier-agent`) running inside each sandbox pod,
communicating with the server via TCP. Every HTTP route except `GET /health`,
and the WebSocket listener, require the sandbox's bearer token
(`AGENT_PASSWORD`, generated at boot and kept in the sandbox record). WebSocket
URLs carry it as `?token=` because the server's relays dial bare URLs, so
never log them. With no token configured the agent answers 503 everywhere
except `/health`. `/health` reports the agent version and the server warns
once per sandbox when it differs from its own. It also lists `features`, what
this agent supports beyond the base routes (`exec-env`). The agent is baked
into the base image, so a sandbox can run an older agent than the server:
before relying on a feature, `AgentClient` reads the list (once per compute,
dropped with the cached endpoint) and refuses with `AGENT_OUTDATED` (409)
when it is missing, instead of letting the older agent ignore the field.

`exec` runs the command in its own process group and kills the group on
timeout or output overflow. The server sends a 30 s timeout when the caller
passes none. A per-call `env` is layered over the pod env for that command
only (names `[A-Za-z_][A-Za-z0-9_]*` without the reserved `__ATELIER_ENV_`
prefix, no NUL in values; the agent refuses unknown `/exec` fields). The
call wins over everything, the login shell included: `bash -l` sources the
profile after the process starts, and Debian's resets PATH, `profile.d` sets
LANG/LC_ALL and loads the sandbox secrets, and `user: dev` forces HOME/USER.
So each variable also travels as `__ATELIER_ENV_<name>` (names listed in
`__ATELIER_ENV_NAMES`), and a fixed prologue in front of the command
re-exports them once the profile ran, then unsets the copies. Values never
enter the script text. A per-call HOME, USER or PATH replaces the sandbox's
for that command (a PATH must be complete). Without `env` the command runs
unchanged.

```
┌─────────────────────────────────────────────────────────────────┐
│                    Sandbox Agent                                 │
│                                                                 │
│  Core Responsibilities:                                         │
│  ├── Config API (TCP:9998) — runtime pushes SandboxSpec-derived │
│  │   config, agent supervises processes accordingly             │
│  ├── Process supervision — readiness/primary/after/restart/lazy │
│  ├── Overlay materialize — assembles /home/dev from toolset     │
│  │   squashfs blobs + /data/upper before sshd starts            │
│  ├── Attach bridge (TCP:9997) — unified stdio/PTY relay with a  │
│  │   single-writer guard, used for ACP sessions and process     │
│  │   attach; also serves ad-hoc terminal sessions at            │
│  │   /terminal/{id} (no separate terminal port)                 │
│  ├── File system operations, command execution (/exec)          │
│  ├── Activity measurement (GET /activity) — network bytes per   │
│  │   minute (interface counters), file writes (fanotify), CPU   │
│  │   (cgroup) for idle auto-pause                               │
│  └── Toolset build/capture (content-hash artifacts pushed to Zot)│
└─────────────────────────────────────────────────────────────────┘
```

**Why Rust?** Bun crashes inside Cloud Hypervisor VMs due to AVX
instruction issues (SIGILL). The agent is compiled as a static musl binary
(`FROM scratch` image) for maximum compatibility.

---

## API Overview

The server exposes its API on port 4000, split into three surfaces plus MCP:

| Group | Prefix | Description |
|-------|--------|--------------|
| Health | `/health` | Liveness and readiness probe |
| Runtime (mechanism) | `/v1/sandboxes`, `/v1/prebuilds`, `/v1/toolsets`, `/v1/images`, `/v1/jobs` | Sandbox lifecycle, files, processes, ports, exec, attach, snapshots, the job feed |
| Control (policy) | `/api/users`, `/api/organizations`, `/api/transfers`, `/api/secrets`, `/api/toolboxes`, `/api/api-keys`, `/api/ssh-keys`, `/api/config`, `/api/github` | Identity, orgs, ownership transfers, secrets, toolboxes, server config |
| Sessions | `/sessions/*` | ACP sessions, terminal, and agent tasks (`/sessions/tasks`) |
| Auth | `/auth/*` | GitHub OAuth, `/auth/me`, `/auth/forward`, `/auth/wake` |
| OAuth server | `/oauth/*`, `/.well-known/oauth-*`, `/api/oauth/*` | Atelier as an OAuth 2.1 authorization server for MCP clients and integrations; the console's consent and connected-apps routes ([OAuth](oauth.md)) |
| MCP | `/mcp`, `/mcp/admin` | Sandbox tools for agents, and admin tools for server admins |

Full API documentation is at `/swagger` when the server is running.

### Application layer

HTTP routes and MCP tools are thin callers of `api/app/`
(`SandboxOps`, `ToolboxOps`), so both surfaces share validation, org
resolution, job tracking and auto-resume. `api/container.ts` only wires.

### MCP

Two endpoints, one auth. The bearer token is an `atl_` API key, an `ato_`
OAuth access token or a session JWT. A key or grant with the `mcp` scope opens
`/mcp` only. A 401 carries a `WWW-Authenticate` challenge naming the protected
resource metadata, which is how OAuth clients find the authorization server
([OAuth](oauth.md)). Agents shared by several
people use a service account's key ([service accounts](service-accounts.md)).

Both URLs serve two protocol eras, told apart per request (`api/mcp/index.ts`),
on the MCP SDK v2 (`@modelcontextprotocol/server`):

- **2026-07-28**: stateless. Each request gets its own `McpServer`
  (`createMcpHandler`) with the caller passed as `authInfo`; there is no
  session, so a deploy costs the client nothing.
- **2025 era** (an `initialize` handshake, e.g. OpenCode): one stateful
  transport per client, unchanged. Each endpoint keeps its own session map; a
  session id from `/mcp` is unknown (404) on `/mcp/admin`. An unknown session
  answers 404 (the client initializes again), another user's session 401, and
  a session idle for 30 minutes is evicted.

- `/mcp` has 13 tools, in this order: `whoami`, `get_sandbox`,
  `create_sandbox`, `sandbox_lifecycle`, `destroy_sandbox`, `exec`,
  `read_files`, `write_files`, `manage_process`, `expose_port`, `send_prompt`,
  `get_task`, `manage_task`.
- `/mcp/admin` has 4 tools: `manage_prebuilds`, `manage_toolbox`,
  `manage_images`, `server_config`. It answers 403 unless the caller is a
  server admin.

`api/mcp/tools/surface.test.ts` pins both lists, their order, the behaviour
annotations and the output schemas.

Conventions (`api/mcp/format.ts`):

- **Structured results.** Object results are returned as compact JSON text and
  as `structuredContent`; lists are wrapped in objects (`{sandboxes}`,
  `{tasks}`, `{prebuilds}`).
- **No credentials or internals.** `get_sandbox` never returns `generated`
  (agent password, pod IP, host keys). `manage_prebuilds` omits env values and
  file contents of the recipe. In production an unexpected (non-`SandboxError`)
  failure is logged and returned as `Internal server error`.
- **Merged operations.** `get_sandbox` reads one sandbox or lists them;
  `sandbox_lifecycle` covers pause, resume, snapshot, fork and keep awake;
  `send_prompt` starts a task or continues one; `get_task` reads or lists.
  Params that apply to one mode only are rejected in the other.
- **Async by default.** `create_sandbox` returns `{id, status: "creating",
  jobId}` at once (`running` when it claimed a
  [warm sandbox](#warm-pools), after its repo refresh when it had a `repo`), and `get_sandbox` with `waitSeconds` (up to
  50) waits for a status. `name` on `create_sandbox` is an idempotency key. Lifecycle actions
  wait up to `waitSeconds` (default 30) and otherwise return `{jobId}`. A
  client with the Tasks extension gets a task instead (below).
- **Per-call secrets.** `exec` takes `env`, variables for that one command.
  The values reach the agent and nothing else: no spec, job, activity record
  or log line holds them, and a refusal names the variable, not its value.
- **Bounded output.** `exec` returns head and tail of each stream with an
  omitted marker; `read_files` caps bytes per file (default 32 KiB; raw
  bytes with `encoding: "base64"`, how binary files come back);
  `manage_process` logs and `get_task` replies take `maxChars`.
- **Auto-resume.** `exec`, `read_files`, `write_files`, `manage_process` and
  `send_prompt` resume a paused sandbox.
- **Ports.** `expose_port` takes `auth: "forward"` (default) or `"none"`.
- **Annotations.** Every tool declares `readOnlyHint`, `destructiveHint`,
  `idempotentHint` and `openWorldHint`.
- **Errors.** Unexpected failures are logged with the tool name. An unknown
  session id answers 404 (2025-era clients).

#### Tasks extension

The MCP Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663) is defined
for 2026-07-28 only. The SDK has no server side for it, so
`api/mcp/task-extension.ts` is a hand-written `ServerExtension`: a `tools/call`
middleware plus `tasks/get`, `tasks/update` and `tasks/cancel`. It applies
when a 2026-07-28 request declares the extension in its `_meta` client
capabilities. Then a slow tool answers a task handle (`CreateTaskResult`)
instead of making the caller poll another tool. A client without the
extension, and every 2025-era session, gets the unchanged tools
(`get_task` and `get_sandbox` still long-poll with `waitSeconds`).

| Tool | Task | Id | Poll |
|------|------|----|------|
| `send_prompt` | one per agent turn | `tsk_<agentTaskId>.<turnIndex>` | 5 s |
| `create_sandbox`, `sandbox_lifecycle` `fork`/`pause`/`resume`/`snapshot` | one per job | `job_<jobId>` | 2 s |
| `/mcp/admin` `manage_prebuilds` `create`/`refresh`, `manage_images` `rebuild`, `manage_toolbox` `refresh`/`capture` | one per job | `job_<jobId>` | 5 s |

`keep_awake` has no task. Job tasks live in `api/mcp/job-tasks.ts`; the admin
endpoint resolves admin job kinds only, so a job of one endpoint is unknown on
the other.

- **Result.** `tasks/get` returns what the tool would have answered had it
  waited: the reply, the running sandbox, the prebuild. A failed turn or job
  is `completed` with an `isError` tool result (`failed` is reserved for
  JSON-RPC errors); a cancelled one is `cancelled`. Once the sandbox a
  finished boot or resume made can't be read (destroyed since), the task
  answers what the job's row recorded of it, not an error.
- **Cancel.** `tasks/cancel` is cooperative and always acknowledged. A
  running sandbox lifecycle job cannot be cancelled, and cancelling a turn
  leaves the agent task open.
- **Access.** Checked on every `tasks/*` call with the record's own rules:
  sandbox access for turns, `api/job-access.ts` for jobs. An unknown id and
  another user's id both answer `-32602` "Task not found".
- **Retention.** `ttlMs` is 7 days. A server restart keeps only an agent
  task's latest turn, so an earlier turn's task is then not found. There are
  no push notifications: clients poll `tasks/get`.

### Scripting sandboxes

An agent that writes and runs one-off scripts (page an API, call a chain,
plot a chart) keeps one sandbox per conversation, driven over `/mcp` with a
[service account](service-accounts.md)'s key:

1. `create_sandbox` with a `name` (the idempotency key) and an inline
   `prebuild` recipe. The recipe needs no repo: a base image, `files` and
   `build` steps. It is content-addressed: the first create bakes it, the
   next ones boot from its snapshot, and a change to the recipe or to the
   base image (the key holds its digest) bakes again.

   ```json
   {
     "name": "scripts-<conversation id>",
     "spec": { "source": { "image": "dev-base" } },
     "prebuild": {
       "source": { "image": "dev-base" },
       "files": [
         {
           "path": "/home/dev/scripts/package.json",
           "content": "{\"dependencies\":{\"viem\":\"^2\"}}"
         }
       ],
       "build": ["cd /home/dev/scripts && bun install"]
     }
   }
   ```

2. `write_files` the script, then `exec` it with `cwd` and `env`. The
   secrets a script needs (API tokens) go in `env` on every call: layered
   over the sandbox's env for that command only and never stored at
   Atelier, so the agent's own secret store stays the one place to rotate
   them. A secret the sandbox needs at every boot is an org secret instead
   (`{"$secret": "NAME"}` in `spec.env`).
3. `read_files` what the script wrote; a binary file (a PNG chart) with
   `encoding: "base64"`, `maxBytes` counting raw bytes.
4. `destroy_sandbox` when the conversation ends. In between, idle auto-pause
   pauses the sandbox and the next `exec` resumes it.

`exec` `env` needs an agent that reports `exec-env` on `/health`. A sandbox
whose base image was built before it answers `AGENT_OUTDATED` instead of
running the command without the variables: rebuild the base image (console
Images page, or `manage_images`), then create a new sandbox; the recipe
re-bakes on the new image. `POST /v1/sandboxes/:id/exec` takes the same
`env`.

### Agent tasks

A task is one server-driven ACP session (`AgentDispatch.openSession`) plus
bookkeeping, implemented by `AgentTaskService` (`sessions/task.service.ts`).
The MCP tools (`api/mcp/tools/tasks.ts`) and the console routes
(`/sessions/tasks`) are thin callers.

- `send_prompt` returns at once; each prompt runs as a background turn.
  `get_task` (optionally long-polling, `waitSeconds` capped at 50 s) reports
  `running`, `idle`, `failed`, `cancelled` or `closed`, plus the reply.
  `turn.reply` is the agent's concluding message and appears once the turn has
  ended; while it runs you get `turn.progress` and recent `toolCalls`.
- **No permission step.** Every `session/request_permission` is answered at
  once with an allow (`allow_always`, else `allow_once`, else any non-reject
  option); the agent never waits for a person, and opencode is configured with
  `permission: "allow"`. The VM and the network policy are the boundary.
- **Persistence.** Tasks live in the `agent_tasks` table. A turn left running
  by a previous process is marked `failed` ("The server restarted during this
  turn"). A task idle for an hour is parked: its ACP connection is released and
  the next prompt reopens the session with `session/load` (a paused sandbox is
  resumed first). Tasks are forgotten after a week, and at most 20 are active
  per user.
- **Git result.** At the end of each non-failed turn the server runs one
  command in the task's cwd (5 s budget) and stores `{branch, headSha,
  commitsAhead, diffStat, capturedAt}`. A failure leaves the result empty and
  never fails the turn. There is no PR URL yet.
- **Routes.** `GET /sessions/tasks` and `GET /sessions/tasks/:taskId` list
  tasks in sandboxes the caller can access. `POST /sessions/tasks` starts one
  (`source: "console"`), `POST /:taskId/prompt` adds a turn, `POST
  /:taskId/cancel` cancels, `DELETE /:taskId` closes. Actions work only on
  tasks you dispatched.
- **Replay.** The ACP stream is attached with `replay=0`, so a new connection
  does not re-deliver an old turn's output.
- When a sandbox's `acp` process restarts, the connection notices a changed
  run (`pid`, `startedAt`) before a follow-up and every 10 s during a turn, so
  a turn fails instead of hanging.
- A reply holds the agent's answer only: harness status text (pi-acp's startup
  banner) is filtered through the harness's `startupNotice` and `isNotice`.

### Console

Top navigation: Sandboxes, Spawn, Library (prebuilds, toolboxes and toolsets,
images), Settings (API keys, SSH keys, secrets, config, organizations, users,
service accounts).
The home page leads with the task inbox (needs review, running, failed, seen)
above the sandbox list. A jobs page (`/jobs`) shows the job feed with logs and
cancel. Actions that need a server admin are hidden from other users.
