# Atelier — staging deploy (`hetzner-atelier`)

Standalone manifests for the server + console under
`atelier.hetzner-staging.frak.id`, deployed in parallel to any other stack on
the cluster (own namespaces, own SQLite DB, own ingress host).

## Cluster prerequisites (not managed from this repo)

Shared cluster infra is consumed by name only; nothing in this repo installs
or configures it. infra-core owns kata-deploy, cert-manager + the
ClusterIssuers, TopoLVM, Zot and CLIProxy (Pulumi). The old `charts/atelier`
infra chart and `scripts/deploy-k8s.sh` were removed so they can't conflict
with it.

| Dependency | Name atelier relies on | Where it's referenced |
|------------|------------------------|-----------------------|
| kata-deploy | RuntimeClass `kata-atelier-clh-rs` (`kata-atelier-clh` = rollback) | `30-config.yaml` `kubernetes.runtimeClass` |
| Node | thin-pool loop device with `--direct-io=on`; `kvm_amd sev=0` on AMD | `kata-atelier-values.yaml` header, `docs/constraints.md` |
| TopoLVM | StorageClass `topolvm-thin` (Block volumeMode + block snapshots) | `30-config.yaml` `kubernetes.storageClass` |
| CSI snapshots | VolumeSnapshotClass `atelier-snapshots` | `30-config.yaml` `kubernetes.volumeSnapshotClass` |
| Zot | `zot.zot.svc:5000` (plain HTTP, k3s `registries.yaml` mirror), refusing the sandboxes namespace (below) | `30-config.yaml` `kubernetes.registryUrl`, `55-toolset-registry.yaml` upstream, `deploy.sh` |
| BuildKit | `tcp://buildkitd.buildkit.svc:1234` + Secret `buildkit-client-tls` | `30-config.yaml` `imageBuilder` |
| cert-manager | ClusterIssuer `letsencrypt-frak` | `30-config.yaml` `toolIngressClusterIssuer`, `70-ingress.yaml` |
| Traefik | IngressClass `traefik` | `30-config.yaml`, `70-ingress.yaml` |
| Internet-only egress | NetworkPolicy `sandbox-egress-internet` in `atelier-v2-sandboxes` (infra-core on hetzner-atelier) | `86-sandbox-egress.yaml`, `30-config.yaml` `kubernetes.internetEgressPolicy` (default) |

### Zot must refuse the sandboxes namespace

Sandboxes reach toolsets through the toolsets-only proxy
(`55-toolset-registry.yaml`, `kubernetes.toolsetRegistryUrl`) and must not
reach the registry itself: a sandbox that can talk to Zot can read or
overwrite any base image. The registry's own NetworkPolicy must therefore
refuse `atelier-v2-sandboxes` (on hetzner-atelier: infra-core's `zot-ingress`,
TCP 5000 from every namespace but that one). The node keeps pulling base
images: k3s' network policy controller always accepts traffic from the local
node, so the containerd mirror is not affected. The proxy, in
`atelier-v2-system`, is allowed like any other namespace.

Rollout order: the server must point toolsets at the proxy first (apply
`55-toolset-registry.yaml`, then `30-config.yaml` with
`kubernetes.toolsetRegistryUrl`, and roll the server), and only then may the
registry start refusing the sandboxes namespace. Blobs already on a sandbox's
disk are never pulled again, so running sandboxes are not affected.

### Internet-only egress (`86-sandbox-egress.yaml`)

A sandbox spawned with `security.egress: "internet"` (the security toolbox)
carries the pod label `atelier.dev/egress: internet`, and
`sandbox-egress-internet` limits it to DNS, the toolset proxy and the public
internet. The server reads that policy (`get` on `networkpolicies`,
`10-rbac.yaml`) before creating such a pod and refuses to boot it while the
policy is missing, so a cluster without it fails safe.

- On hetzner-atelier, infra-core owns the policy (`tools/atelier.ts`, with
  the real node IP). Do not apply `86-sandbox-egress.yaml` there.
- Elsewhere, replace `NODE_PUBLIC_IP` in the file with the node's public IP
  (one `/32` per node) and apply it by hand. `kubectl apply` refuses the file
  until the token is replaced, and `deploy.sh` never applies it.

The internet block excludes `0.0.0.0/8`, `10.0.0.0/8` (every pod and
Service, the kube API's ClusterIP included), `100.64.0.0/10`, `127.0.0.0/8`,
`169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `224.0.0.0/4`,
`240.0.0.0/4` and the node's public IP: a hairpin through it reaches the
cluster's ingress controller (CLIProxy's public hostname resolves to it), the
kube API (6443) and the kubelet (10250). If your pod or Service CIDRs sit
outside those ranges, add them. The policy only filters IPv4 by source
address, so the node must also drop pod IPv6 and spoofed pod addresses (on
hetzner-atelier, infra-core's `pod-network-guard`): see
`docs/constraints.md`, "Privileged Sandboxes Need Source Checks on the
Node".

The atelier-side requirements on the Kata runtime (what the sandbox guest
assumes) are recorded in `kata-atelier-values.yaml`; keep infra-core's
release in sync with it when either side changes.

## What it deploys

- `atelier-v2-system` ns: server+console Deployment, Service, Ingress, config
  ConfigMap, data PVC, RBAC (SA `atelier-v2`).
- `atelier-v2-sandboxes` ns: sandbox pods land here. opencode, pi and
  code-server come from toolboxes, built as toolset artifacts (published to
  Zot, materialized by the guest agent at boot into `~/.local`) — no PVC/Job
  (`docs/archive/proposals/composed-prebuild-volumes.md` §6 "kill
  shared-binaries"). A default-deny NetworkPolicy
  (`85-network-policy.yaml`) admits only the server pod and Traefik. Sandbox
  pods get no service-account token and no service links (nothing in them
  calls the Kubernetes API).
- `atelier-v2-system` also runs `atelier-v2-toolsets`
  (`55-toolset-registry.yaml`): an nginx in front of Zot that passes
  `toolsets/` repositories only (pull and push; no other repository, no
  delete, no cross-repository mount, no catalog), reachable from the
  sandboxes namespace only. It is the `kubernetes.toolsetRegistryUrl` in
  `30-config.yaml`.
- Runtime class: sandboxes run under `kata-atelier-clh-rs` (`30-config.yaml`),
  a kata-deploy `customRuntimes` = stock runtime-rs `clh-runtime-rs` + a Kata
  `config.d` drop-in (virtio-blk + `block_device_cache_direct`) and a 384Mi
  pod overhead, so the pod memory limit bounds the whole VM (see
  `kata-atelier-values.yaml`). `kata-atelier-clh` (Go runtime) stays defined
  as the rollback: workspace disks move between the two unchanged, so a
  rollback is flipping `runtimeClass` back + pause/resume. Gate any runtime
  change with `kata-eval/validate.sh` (see `kata-eval/README.md`).
  The workspace PVC is a `volumeMode: Block` volume; Kata passes it to the
  guest as virtio-blk and the guest formats/mounts ext4 at `/data`, giving
  overlayfs real `trusted.overlay.*` (no `userxattr`) — Option C of
  `docs/archive/plans/toolset-inplace-update-fix-options.md`. Defined as a
  kata-deploy custom runtime (infra-core's release), so it survives
  kata-deploy rolls. The storage class (`topolvm-thin`) must permit
  `Block` volumeMode and block-volume snapshots (TopoLVM thin does).
- Images: `zot.zot.svc:5000/atelier-server:v2` + `atelier-console:v2`
  (built in-cluster via BuildKit, pushed to the internal Zot registry).

## Secret (not in git)

The Deployment reads `atelier-v2-secrets`. Create it before deploying:

```sh
kubectl --context hetzner-atelier -n atelier-v2-system create secret generic atelier-v2-secrets \
  --from-literal=ATELIER_GITHUB_CLIENT_ID=<id> \
  --from-literal=ATELIER_GITHUB_CLIENT_SECRET=<secret> \
  --from-literal=ATELIER_JWT_SECRET=<jwt> \
  --from-literal=SANDBOX_SECRETS_KEY=<32-char-hex>
```

`SANDBOX_SECRETS_KEY` is required: the server refuses to start in production
without it. It also encrypts users' stored GitHub tokens, so never rotate it
casually.

### Service account secrets (infra-core)

`30-config.yaml` declares the `frak-agents` service account
([docs/service-accounts.md](../../docs/service-accounts.md)), the identity of
the agents behind AgentGateway. Its two secrets are env vars from the
`atelier-v2-service-accounts` Secret, which infra-core writes
(`infra/hetzner/tools/atelier-service-account.ts`):

| Key | What |
|-----|------|
| `FRAK_AGENTS_API_KEY` | The account's API key (`atl_…`), generated by infra-core and also sent by AgentGateway |
| `FRAK_AGENTS_GITHUB_APP_KEY` | Private key of the `frak-atelier` GitHub App (App ID 5719507), SST secret `HETZNER_ATELIER_GITHUB_APP_PRIVATE_KEY` |

The server refuses to start in production when either is unset, and the
Deployment is Recreate: deploy infra-core before applying a
`50-deployment.yaml` that references the Secret. `deploy.sh` applies
`30-config.yaml` but not `50-deployment.yaml`; apply that one by hand when its
env changes, then run `deploy.sh`. Both values are read at startup: after a
rotation in infra-core, roll the server (`deploy.sh rollout`).

### Coordinator model (optional)

The variables of
[Coordinator model](../../docs/advanced-configuration.md#coordinator-model), as
keys of a Secret named `atelier-v2-coordinator`. Without it, projects run with a
single session and no coordinator. Apply `50-deployment.yaml` by hand once, and
roll the server after a change.

## Config rule

`30-config.yaml` holds infrastructure keys only: domains, namespaces, auth
(including `auth.defaultOrg`), registry, storage, runtime class, ingress
annotations and the image builder. Operational keys (idle auto-pause,
retention, jobs concurrency, default image, size and resources, agent image)
are edited by server admins on the console Config page. Setting one in the file
locks it, so leave them out unless you want to pin them. The server refuses to
start on invalid JSON or an unknown key. See
[`docs/advanced-configuration.md`](../../docs/advanced-configuration.md).

The GitHub OAuth app's callback URL must be
`https://atelier.hetzner-staging.frak.id/auth/callback`, org restricted to
`frak-id`.

## Apply

```sh
kubectl --context hetzner-atelier apply -f infra/k8s/00-namespaces.yaml
kubectl --context hetzner-atelier apply -f infra/k8s/10-rbac.yaml
# check the infra-core prerequisites above exist (at least the runtime class):
kubectl --context hetzner-atelier get runtimeclass kata-atelier-clh-rs
# the toolsets-only registry proxy, before the 30-config.yaml that points at it
kubectl --context hetzner-atelier apply -f infra/k8s/55-toolset-registry.yaml
kubectl --context hetzner-atelier apply -f infra/k8s/30-config.yaml
kubectl --context hetzner-atelier apply -f infra/k8s/40-server-pvc.yaml
# create the secret (above), then:
kubectl --context hetzner-atelier apply -f infra/k8s/50-deployment.yaml
kubectl --context hetzner-atelier apply -f infra/k8s/60-service.yaml
kubectl --context hetzner-atelier apply -f infra/k8s/70-ingress.yaml
# forward-auth for `auth: "forward"` tool URLs and the atelier-wake middleware for
# public previews (both referenced by 30-config.yaml)
kubectl --context hetzner-atelier apply -f infra/k8s/80-forward-auth.yaml
# default-deny ingress for sandbox pods (only the server + ingress controller get in)
kubectl --context hetzner-atelier apply -f infra/k8s/85-network-policy.yaml
# NOT on hetzner-atelier (infra-core owns it): replace NODE_PUBLIC_IP first
# kubectl apply -f infra/k8s/86-sandbox-egress.yaml
```

## Rebuild images (in-cluster, no local docker)

`deploy.sh` builds with the cluster BuildKit and pushes to Zot; no local
Docker needed. It starts a short-lived `moby/buildkit` builder pod in the
`buildkit` namespace (mTLS via Secret `buildkit-client-tls`), ships the repo
as a tarball, and runs `buildctl` against `buildkitd.buildkit.svc:1234`.

```sh
infra/k8s/deploy.sh                 # build server + console, apply config, roll
infra/k8s/deploy.sh server console  # build only these, then roll
infra/k8s/deploy.sh rollout         # just restart the deployment
infra/k8s/deploy.sh agent dev-base  # bootstrap: rebuild the base-image chain
```

- Each build pushes `atelier-server` / `atelier-console` as `:v2` **and** as an
  immutable `:<git short sha>`. The Deployment is then patched to the sha tag
  with `imagePullPolicy: IfNotPresent`, so a node restart never pulls a
  different image. The manifest in `50-deployment.yaml` keeps the floating
  `:v2` as the bootstrap value for a first apply.
- `deploy.sh` applies `10-rbac.yaml`, `60-service.yaml`,
  `80-forward-auth.yaml`, `85-network-policy.yaml`,
  `55-toolset-registry.yaml` (waiting for the proxy to be ready) and
  `30-config.yaml` before the roll (never `86-sandbox-egress.yaml`). See
  `docs/setup.md` for the upgrade order.
- `agent` and `dev-base` are opt-in: the running server builds base images on
  demand through BuildKit (`imageBuilder.kind=buildkit`). Build them by hand
  only to bootstrap a fresh registry. `dev-base` COPYs the agent from Zot, so
  build `agent` first.
- `deploy.sh` also copies `buildkit-client-tls` into the sandbox namespace
  (the server's build Jobs run there) and applies `30-config.yaml`,
  `60-service.yaml` and `80-forward-auth.yaml` before rolling, so config and
  code ship together.
- The repo `.dockerignore` must not exclude workspace `apps/*/package.json`
  files (bun's frozen install needs the full workspace graph); the build pod
  writes a trimmed `.dockerignore`.
- Zot rejects manifests without `oci-mediatypes=true,image-manifest=true`;
  `deploy.sh` sets them.
