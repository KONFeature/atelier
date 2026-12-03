import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  Download,
  KeyRound,
  Loader2,
  Plus,
  Terminal,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  sshConnectionQuery,
  sshKeysListQuery,
  useCreateSshKey,
  useDeleteSshKey,
} from "@/api/queries/ssh-keys";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CopyableCode } from "@/components/copyable-code";
import {
  AfterSetupHint,
  downloadPrivateKey,
  PlatformPicker,
  SetupSnippet,
  shellName,
  usePlatform,
} from "@/components/ssh-setup";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { formatRelativeTime } from "@/lib/formatters";
import { canGenerateSshKeys, generateSshKeyPair } from "@/lib/ssh-keygen";
import { keyExpiry } from "@/lib/ssh-keys";
import {
  type ClientPlatform,
  defaultKeyPath,
  keyComment,
  ownKeyCommands,
  privateKeyFileName,
  type SshConnection,
  sshAlias,
} from "@/lib/ssh-setup";

export const Route = createFileRoute("/settings/ssh-keys")({
  component: SshKeysPage,
});

interface SshKeyRow {
  id: string;
  name: string;
  fingerprint: string;
  type: "generated" | "uploaded";
  expiresAt: string | null;
  createdAt: string;
}

function SshKeysPage() {
  const {
    data: keys,
    isPending,
    isError,
    error,
  } = useQuery(sshKeysListQuery());
  const connection = useQuery(sshConnectionQuery());
  const [createOpen, setCreateOpen] = useState(false);
  const [setupKey, setSetupKey] = useState<SshKeyRow | null>(null);
  const unavailable = connection.data?.available === false;

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground">
          Your keys open SSH into your sandboxes and your organizations'. Your
          terminal, VS Code and Cursor connect through them.
        </p>
        <Button
          size="sm"
          className="shrink-0"
          onClick={() => setCreateOpen(true)}
        >
          <Plus />
          Add SSH key
        </Button>
      </div>
      {unavailable ? <NoGatewayNotice /> : null}
      {isPending ? (
        <Skeleton className="h-16 w-full" />
      ) : isError ? (
        <p className="text-sm text-destructive">
          {error instanceof Error ? error.message : "Failed to load"}
        </p>
      ) : keys.length === 0 ? (
        <EmptyState
          icon={KeyRound}
          title="No SSH keys yet"
          description="Generate one here in a click, or add the public half of a key you already have."
          action={
            <Button onClick={() => setCreateOpen(true)}>
              <Plus />
              Add SSH key
            </Button>
          }
        />
      ) : (
        <div className="space-y-2">
          {keys.map((key) => (
            <SshKeyCard
              key={key.id}
              sshKey={key}
              onSetup={unavailable ? undefined : () => setSetupKey(key)}
            />
          ))}
        </div>
      )}
      <AddSshKeyDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        connection={connection.data?.available ? connection.data : undefined}
      />
      <SetupDialog
        sshKey={setupKey}
        connection={connection.data?.available ? connection.data : undefined}
        onOpenChange={(open) => {
          if (!open) setSetupKey(null);
        }}
      />
    </div>
  );
}

function NoGatewayNotice() {
  return (
    <Card>
      <CardContent className="flex items-start gap-3 p-4 text-sm">
        <Terminal className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="space-y-1">
          <p className="font-medium">SSH isn't available on this server</p>
          <p className="text-muted-foreground">
            In local mode there's no SSH gateway, so keys don't reach the
            sandboxes. Use the terminal on a sandbox's page instead.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}

function ExpiryBadge({ expiresAt }: { expiresAt: string | null }) {
  const expiry = keyExpiry(expiresAt, Date.now());
  switch (expiry.state) {
    case "never":
      return null;
    case "expired":
      return <Badge variant="danger">expired</Badge>;
    case "expiring":
      return (
        <Badge variant="warning">
          expires in {expiry.days} {expiry.days === 1 ? "day" : "days"}
        </Badge>
      );
    case "valid":
      return <Badge variant="neutral">expires in {expiry.days} days</Badge>;
  }
}

function SshKeyCard({
  sshKey,
  onSetup,
}: {
  sshKey: SshKeyRow;
  onSetup?: () => void;
}) {
  const deleteKey = useDeleteSshKey();
  const [confirmOpen, setConfirmOpen] = useState(false);

  return (
    <Card>
      <CardContent className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate font-medium">{sshKey.name}</span>
          <Badge variant="outline">{sshKey.type}</Badge>
          <ExpiryBadge expiresAt={sshKey.expiresAt} />
          <span className="truncate font-mono text-xs text-muted-foreground">
            {sshKey.fingerprint}
          </span>
          <span className="text-xs text-muted-foreground">
            {formatRelativeTime(sshKey.createdAt)}
          </span>
        </div>
        <div className="flex shrink-0 gap-2">
          {onSetup ? (
            <Button variant="outline" size="sm" onClick={onSetup}>
              <Terminal />
              Setup
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="icon"
            disabled={deleteKey.isPending}
            onClick={() => setConfirmOpen(true)}
            aria-label="Delete SSH key"
          >
            {deleteKey.isPending ? (
              <Loader2 className="animate-spin" />
            ) : (
              <Trash2 />
            )}
          </Button>
        </div>
      </CardContent>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Delete SSH key?"
        description={
          <>
            <span className="font-mono">{sshKey.name}</span> will no longer
            grant access. This cannot be undone.
          </>
        }
        onConfirm={() => deleteKey.mutate(sshKey.id)}
      />
    </Card>
  );
}

/** A numbered step of a setup dialog. */
function Step({
  n,
  title,
  children,
}: {
  n: number;
  title: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-sm font-medium">
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs">
          {n}
        </span>
        {title}
      </div>
      <div className="space-y-2 pl-7">{children}</div>
    </div>
  );
}

type AddMode = "generate" | "upload";

const ADD_MODES = [
  { value: "generate", label: "Generate a key" },
  { value: "upload", label: "Use my own key" },
] as const;

/** A generated key once registered: the private half lives only here. */
interface GeneratedKey {
  privateKey: string;
  fileName: string;
}

function randomSuffix(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function AddSshKeyDialog({
  open,
  onOpenChange,
  connection,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Undefined while loading, or where there's no gateway (no snippets). */
  connection: SshConnection | undefined;
}) {
  const createKey = useCreateSshKey();
  const [canGenerate, setCanGenerate] = useState<boolean | null>(null);
  const [mode, setMode] = useState<AddMode>("generate");
  const [platform, setPlatform] = usePlatform();
  const [name, setName] = useState("");
  const [publicKey, setPublicKey] = useState("");
  const [generating, setGenerating] = useState(false);
  const [generated, setGenerated] = useState<GeneratedKey | null>(null);
  const [uploaded, setUploaded] = useState(false);
  /** Downloaded or copied: closing no longer loses the private key. */
  const [saved, setSaved] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    let cancelled = false;
    canGenerateSshKeys().then((ok) => {
      if (cancelled) return;
      setCanGenerate(ok);
      if (!ok) setMode("upload");
    });
    return () => {
      cancelled = true;
    };
  }, []);

  function reset() {
    setName("");
    setPublicKey("");
    setGenerated(null);
    setUploaded(false);
    setSaved(false);
    setMode(canGenerate === false ? "upload" : "generate");
    createKey.reset();
  }

  function close() {
    reset();
    onOpenChange(false);
  }

  function handleOpenChange(next: boolean) {
    if (next) {
      onOpenChange(true);
    } else if (generated && !saved) {
      setConfirmClose(true);
    } else {
      close();
    }
  }

  async function handleGenerate(event: FormEvent) {
    event.preventDefault();
    const keyName = name.trim();
    if (!keyName) return;
    setGenerating(true);
    try {
      const pair = await generateSshKeyPair(keyComment(keyName)).catch(
        (error: unknown) => {
          toast.error("This browser couldn't generate the key");
          throw error;
        },
      );
      // The mutation toasts its own failure.
      await createKey.mutateAsync({
        name: keyName,
        publicKey: pair.publicKey,
        type: "generated",
      });
      // Dismissed while generating: don't bring the key back on reopen.
      if (!openRef.current) return;
      setGenerated({
        privateKey: pair.privateKey,
        fileName: privateKeyFileName(randomSuffix()),
      });
    } catch {
      // Already reported.
    } finally {
      setGenerating(false);
    }
  }

  function handleUpload(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || !publicKey.trim()) return;
    createKey.mutate(
      { name: name.trim(), publicKey: publicKey.trim(), type: "uploaded" },
      { onSuccess: () => setUploaded(true) },
    );
  }

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="max-h-[90dvh] max-w-2xl grid-cols-[minmax(0,1fr)] overflow-y-auto">
          {generated ? (
            <GeneratedKeySetup
              generated={generated}
              connection={connection}
              platform={platform}
              onPlatformChange={setPlatform}
              onSaved={() => setSaved(true)}
              onDone={() => handleOpenChange(false)}
            />
          ) : uploaded ? (
            <UploadedKeySetup
              connection={connection}
              platform={platform}
              onPlatformChange={setPlatform}
              onDone={close}
            />
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>Add SSH key</DialogTitle>
              </DialogHeader>
              <SegmentedControl
                options={ADD_MODES}
                value={mode}
                onChange={setMode}
              />
              {mode === "generate" ? (
                <form onSubmit={handleGenerate} className="space-y-3">
                  {canGenerate === false ? (
                    <p className="text-sm text-destructive">
                      This browser can't generate Ed25519 keys. Use your own key
                      instead.
                    </p>
                  ) : null}
                  <p className="text-sm text-muted-foreground">
                    The key is created in your browser: Atelier only stores its
                    public half. It expires after 90 days.
                  </p>
                  <div className="space-y-1">
                    <Label htmlFor="ssh-gen-name">Name</Label>
                    <Input
                      id="ssh-gen-name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="My laptop"
                      required
                      autoFocus
                    />
                  </div>
                  <DialogFooter>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => handleOpenChange(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      loading={generating}
                      disabled={canGenerate !== true}
                    >
                      <KeyRound />
                      Generate key
                    </Button>
                  </DialogFooter>
                </form>
              ) : (
                <form onSubmit={handleUpload} className="space-y-4">
                  <Step
                    n={1}
                    title={
                      <span className="flex flex-1 flex-wrap items-center justify-between gap-2">
                        Create a key (skip if you have one)
                        <PlatformPicker
                          value={platform}
                          onChange={setPlatform}
                        />
                      </span>
                    }
                  >
                    <p className="text-xs text-muted-foreground">
                      In {shellName(platform)}.{" "}
                      {platform === "linux"
                        ? "It prints the public key to paste below."
                        : "It copies the public key to paste below."}
                    </p>
                    <CopyableCode
                      label="key creation commands"
                      value={ownKeyCommands(platform, sshAlias(connection))}
                    />
                  </Step>
                  <Step n={2} title="Paste its public key">
                    <div className="space-y-1">
                      <Label htmlFor="ssh-name">Name</Label>
                      <Input
                        id="ssh-name"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="My laptop"
                        required
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="ssh-public-key">Public key</Label>
                      <Textarea
                        id="ssh-public-key"
                        value={publicKey}
                        onChange={(e) => setPublicKey(e.target.value)}
                        spellCheck={false}
                        required
                        placeholder="ssh-ed25519 AAAA…"
                        className="min-h-24 p-2 font-mono text-xs"
                      />
                    </div>
                  </Step>
                  <DialogFooter>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => handleOpenChange(false)}
                    >
                      Cancel
                    </Button>
                    <Button type="submit" loading={createKey.isPending}>
                      Add key
                    </Button>
                  </DialogFooter>
                </form>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirmClose}
        onOpenChange={setConfirmClose}
        title="Close without saving the private key?"
        description="It isn't stored anywhere and can't be shown again: you would have to delete this key and generate a new one."
        confirmLabel="Close anyway"
        onConfirm={close}
      />
    </>
  );
}

function GeneratedKeySetup({
  generated,
  connection,
  platform,
  onPlatformChange,
  onSaved,
  onDone,
}: {
  generated: GeneratedKey;
  connection: SshConnection | undefined;
  platform: ClientPlatform;
  onPlatformChange: (platform: ClientPlatform) => void;
  onSaved: () => void;
  onDone: () => void;
}) {
  const [pasteInstead, setPasteInstead] = useState(false);
  return (
    <>
      <DialogHeader>
        <DialogTitle>Save your private key</DialogTitle>
        <DialogDescription>
          The key is registered. Its private half exists only in this window: it
          can't be shown again once you close it.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted-foreground">Your computer</span>
        <PlatformPicker value={platform} onChange={onPlatformChange} />
      </div>
      {pasteInstead ? (
        <Step n={1} title={`Run this in ${shellName(platform)}`}>
          <p className="flex items-start gap-1.5 text-xs text-warning">
            <TriangleAlert className="mt-px size-3.5 shrink-0" />
            The private key is inside the script, so it ends up in your shell
            history.
          </p>
          {connection ? (
            <SetupSnippet
              platform={platform}
              connection={connection}
              source={{ kind: "inline", privateKey: generated.privateKey }}
              onCopied={onSaved}
            />
          ) : (
            <CopyableCode
              label="private key"
              value={generated.privateKey}
              onCopied={onSaved}
            />
          )}
          <Button
            variant="link"
            size="sm"
            className="h-auto px-0"
            onClick={() => setPasteInstead(false)}
          >
            Download the key instead
          </Button>
        </Step>
      ) : (
        <>
          <Step n={1} title="Download the private key">
            <Button
              onClick={() => {
                downloadPrivateKey(generated.privateKey, generated.fileName);
                onSaved();
              }}
            >
              <Download />
              Download {generated.fileName}
            </Button>
            <p className="text-xs text-muted-foreground">
              Saved to your Downloads folder; the script below moves it to{" "}
              <code className="font-mono">
                {defaultKeyPath(sshAlias(connection))}
              </code>
              .
            </p>
          </Step>
          {connection ? (
            <Step n={2} title={`Run this in ${shellName(platform)}`}>
              <SetupSnippet
                platform={platform}
                connection={connection}
                source={{ kind: "download", fileName: generated.fileName }}
              />
              <Button
                variant="link"
                size="sm"
                className="h-auto px-0"
                onClick={() => setPasteInstead(true)}
              >
                Skip the download: paste the key in the terminal instead
              </Button>
            </Step>
          ) : null}
        </>
      )}
      {connection ? <AfterSetupHint connection={connection} /> : null}
      <DialogFooter>
        <Button onClick={onDone}>Done</Button>
      </DialogFooter>
    </>
  );
}

function UploadedKeySetup({
  connection,
  platform,
  onPlatformChange,
  onDone,
}: {
  connection: SshConnection | undefined;
  platform: ClientPlatform;
  onPlatformChange: (platform: ClientPlatform) => void;
  onDone: () => void;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>Key added</DialogTitle>
        <DialogDescription>
          {connection
            ? "One last step: point SSH at Atelier."
            : "It will be used once this server has an SSH gateway."}
        </DialogDescription>
      </DialogHeader>
      {connection ? (
        <ExistingKeySetup
          connection={connection}
          platform={platform}
          onPlatformChange={onPlatformChange}
        />
      ) : null}
      <DialogFooter>
        <Button onClick={onDone}>Done</Button>
      </DialogFooter>
    </>
  );
}

/** The SSH config for a key already on the machine, at an editable path. */
function ExistingKeySetup({
  connection,
  platform,
  onPlatformChange,
}: {
  connection: SshConnection;
  platform: ClientPlatform;
  onPlatformChange: (platform: ClientPlatform) => void;
}) {
  const [path, setPath] = useState(() => defaultKeyPath(sshAlias(connection)));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted-foreground">Your computer</span>
        <PlatformPicker value={platform} onChange={onPlatformChange} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="ssh-key-path">Private key on that computer</Label>
        <Input
          id="ssh-key-path"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          spellCheck={false}
          className="font-mono text-xs"
        />
      </div>
      <p className="text-sm font-medium">Run this in {shellName(platform)}</p>
      <SetupSnippet
        platform={platform}
        connection={connection}
        source={{ kind: "existing", path }}
      />
      <AfterSetupHint connection={connection} />
    </div>
  );
}

function SetupDialog({
  sshKey,
  connection,
  onOpenChange,
}: {
  sshKey: SshKeyRow | null;
  connection: SshConnection | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const [platform, setPlatform] = usePlatform();
  return (
    <Dialog open={sshKey !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] max-w-2xl grid-cols-[minmax(0,1fr)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Set up {sshKey?.name}</DialogTitle>
          <DialogDescription>
            {sshKey?.type === "generated"
              ? "For the private key saved when this key was generated. Lost it? Delete this key and generate a new one."
              : "Configures SSH on a computer that has this key."}
          </DialogDescription>
        </DialogHeader>
        {connection ? (
          <ExistingKeySetup
            connection={connection}
            platform={platform}
            onPlatformChange={setPlatform}
          />
        ) : (
          <Skeleton className="h-40 w-full" />
        )}
      </DialogContent>
    </Dialog>
  );
}
