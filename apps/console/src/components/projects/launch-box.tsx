import {
  normalizeBranch,
  PROJECT_LIMITS,
  type ProjectDetail,
} from "@atelier/spec";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  GitBranch,
  Paperclip,
  Play,
  RotateCcw,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { currentUserQuery } from "@/api/queries/auth";
import { githubReposQuery } from "@/api/queries/github";
import { organizationsListQuery } from "@/api/queries/organizations";
import {
  projectCapabilitiesQuery,
  projectDetailQuery,
  useCreateProject,
} from "@/api/queries/projects";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { OrgSelect } from "@/components/org-select";
import { RepoPicker } from "@/components/repos/repo-spawn-card";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { GithubIcon } from "@/components/ui/github-icon";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { useRepoCatalog, useRepoInspection } from "@/hooks/use-repo-catalog";
import { formatBytes } from "@/lib/formatters";
import {
  DRAFT_FILLED,
  fillLaunchDraft,
  type LaunchDraft,
  loadDraftFiles,
  loadLaunchDraft,
  parseBudget,
  saveDraftFiles,
  saveLaunchDraft,
  startRepo,
  toBase64,
} from "@/lib/launch-draft";
import { pickDefaultOrgId } from "@/lib/orgs";
import { latestBranch } from "@/lib/repo-catalog";
import { cn } from "@/lib/utils";

type DraftRepo = NonNullable<LaunchDraft["repo"]>;

function BranchSelect({
  repo,
  branch,
  onChange,
}: {
  repo: DraftRepo;
  branch: string | undefined;
  onChange: (branch: string | undefined) => void;
}) {
  const { defaultBranch } = repo;
  // "" is the default branch of a repo whose default isn't known.
  const current = branch ?? defaultBranch ?? "";
  const { branches } = useRepoInspection(
    { ...repo, defaultBranch: current },
    undefined,
  );
  const listed = [
    ...new Set([
      ...(defaultBranch ? [] : [""]),
      ...(branches.includes(current) ? [] : [current]),
      ...branches.filter(Boolean),
    ]),
  ];
  return (
    <div className="relative min-w-0 flex-1 sm:max-w-48 sm:flex-none">
      <GitBranch className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
      <NativeSelect
        aria-label="Branch"
        value={current}
        onChange={(e) => {
          const next = e.target.value;
          onChange(
            defaultBranch
              ? normalizeBranch(next, defaultBranch)
              : next || undefined,
          );
        }}
        className="h-11 truncate pl-9 text-[16px] pointer-fine:h-9 pointer-fine:text-sm"
      >
        {listed.map((name) => (
          <option key={name} value={name}>
            {name || "Default branch"}
          </option>
        ))}
      </NativeSelect>
    </div>
  );
}

function RepoDialog({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (repo: DraftRepo | undefined, branch?: string) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="grid-cols-1">
        <DialogHeader>
          <DialogTitle>Repository</DialogTitle>
          <DialogDescription>
            The agent works on a clone of it, in its own sandbox.
          </DialogDescription>
        </DialogHeader>
        <RepoChoice onPick={onPick} />
        <Button
          variant="outline"
          size="touch"
          onClick={() => onPick(undefined)}
        >
          Work without a repository
        </Button>
      </DialogContent>
    </Dialog>
  );
}

/** Mounted with the dialog, so the catalog only loads when asked for. */
function RepoChoice({
  onPick,
}: {
  onPick: (repo: DraftRepo, branch?: string) => void;
}) {
  const catalog = useRepoCatalog();
  if (catalog.isPending) return <Skeleton className="h-40 w-full" />;
  if (catalog.error) {
    return <p className="text-sm text-destructive">{catalog.error.message}</p>;
  }
  if (!catalog.connected) {
    return (
      <p className="text-sm text-muted-foreground">
        GitHub isn't connected for your account, so your repositories can't be
        listed.
      </p>
    );
  }
  return (
    <RepoPicker
      entries={catalog.entries}
      onSelect={(entry) => {
        const { owner, name, fullName, cloneUrl, defaultBranch } = entry.repo;
        onPick(
          { owner, name, fullName, cloneUrl, defaultBranch },
          latestBranch(entry),
        );
      }}
    />
  );
}

/** Fills the launch box with a failed project's task; it starts nothing. */
export function StartAgain({ projectId }: { projectId: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const userId = useQuery(currentUserQuery()).data?.id ?? "";
  const { data: project } = useQuery(projectDetailQuery(projectId));
  const [asking, setAsking] = useState(false);

  const fill = useMutation({
    mutationFn: async ({
      project,
      replace,
    }: {
      project: ProjectDetail;
      replace: boolean;
    }) => {
      const { repoUrl, baseBranch, budgetUsd } = project;
      const listed = repoUrl
        ? await queryClient
            .fetchQuery(githubReposQuery())
            .then((data) => data.repos)
            .catch(() => [])
        : [];
      return fillLaunchDraft(
        {
          userId,
          prompt: project.prompt,
          budget: budgetUsd === undefined ? "" : String(budgetUsd),
          orgId: project.orgId,
          ...(repoUrl ? startRepo(repoUrl, baseBranch, listed) : {}),
          start: project.mode === "coordinated" ? "plan" : undefined,
        },
        replace,
      );
    },
    onSuccess: async (filled) => {
      if (!filled) return setAsking(true);
      await navigate({ to: "/" });
      window.scrollTo({ top: 0 });
    },
  });

  return (
    <>
      <Button
        size="touch"
        disabled={!project}
        loading={fill.isPending}
        onClick={() => project && fill.mutate({ project, replace: false })}
      >
        {fill.isPending ? null : <RotateCcw />}
        Start again
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Replace what's in the launch box?"
        description="It already holds text or files. Starting again removes them and puts this project's task there."
        confirmLabel="Replace"
        onConfirm={() =>
          project && fill.mutateAsync({ project, replace: true })
        }
      />
    </>
  );
}

/** Give a prompt and walk away: what to do, where, and Go. */
export function LaunchBox() {
  const navigate = useNavigate();
  const create = useCreateProject();
  const { data: capabilities } = useQuery(projectCapabilitiesQuery());
  const { data: orgs } = useQuery(organizationsListQuery());
  // The root layout only shows pages once the user is known.
  const userId = useQuery(currentUserQuery()).data?.id ?? "";
  const [draft, setDraft] = useState(() => loadLaunchDraft(userId));
  const [files, setFiles] = useState<File[]>([]);
  const [repoOpen, setRepoOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [needsRepo, setNeedsRepo] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => saveLaunchDraft(draft), [draft]);
  useEffect(() => {
    const refill = () => {
      setDraft(loadLaunchDraft(userId));
      setFiles([]);
    };
    window.addEventListener(DRAFT_FILLED, refill);
    return () => window.removeEventListener(DRAFT_FILLED, refill);
  }, [userId]);
  useEffect(() => {
    void loadDraftFiles(userId).then((saved) =>
      // Files added before the read finished win.
      setFiles((current) => (current.length > 0 ? current : saved)),
    );
  }, [userId]);

  const update = (patch: Partial<LaunchDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));

  function changeFiles(next: File[]) {
    setFiles(next);
    void saveDraftFiles(userId, next);
  }

  function addFiles(added: Iterable<File>) {
    const next = [...files];
    for (const file of added) {
      if (file.size > PROJECT_LIMITS.attachmentBytes) {
        toast.error(
          `${file.name} is too big: ${formatBytes(PROJECT_LIMITS.attachmentBytes)} at most`,
        );
      } else if (next.length >= PROJECT_LIMITS.attachments) {
        toast.error(`${PROJECT_LIMITS.attachments} files at most`);
        break;
      } else next.push(file);
    }
    changeFiles(next);
  }

  const orgId = orgs?.some((org) => org.id === draft.orgId)
    ? draft.orgId
    : pickDefaultOrgId(orgs) || undefined;
  const severalOrgs = (orgs?.length ?? 0) > 1;
  const budget = parseBudget(draft.budget);
  const badBudget = Number.isNaN(budget);
  const busy = create.isPending || preparing;
  const ready = draft.prompt.trim().length > 0 && !badBudget && !busy;
  const orgName = severalOrgs
    ? orgs?.find((org) => org.id === orgId)?.name
    : undefined;

  async function launch(start: "go" | "plan") {
    if (!ready) return;
    setNeedsRepo(start === "plan" && !draft.repo);
    if (start === "plan" && !draft.repo) return;
    setPreparing(true);
    try {
      const attachments = await Promise.all(
        files.map(async (file) => ({
          name: file.name,
          mediaType: file.type || "application/octet-stream",
          content: await toBase64(file),
        })),
      );
      const project = await create.mutateAsync({
        prompt: draft.prompt.trim(),
        start,
        ...(orgId ? { orgId } : {}),
        ...(draft.repo
          ? {
              repoUrl: draft.repo.cloneUrl,
              ...(draft.branch ? { branch: draft.branch } : {}),
            }
          : {}),
        ...(budget !== undefined ? { budgetUsd: budget } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      // The next task is often on the same repo.
      const sent = { prompt: "", budget: "", start: undefined };
      update(sent);
      // Once the person left the page, no state change saves it.
      saveLaunchDraft({ ...draft, ...sent });
      changeFiles([]);
      toast.success(`Starting: ${project.title}`, {
        action: {
          label: "Open",
          onClick: () =>
            navigate({
              to: "/projects/$projectId",
              params: { projectId: project.id },
            }),
        },
      });
    } catch (error) {
      // A failed request already said so; a file that can't be read didn't.
      if (error instanceof DOMException) {
        toast.error("An attached file can't be read. Remove it and try again.");
      }
    } finally {
      setPreparing(false);
    }
  }

  const planFirst = draft.start === "plan" && !!capabilities?.coordinated;

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void launch(planFirst ? "plan" : "go");
    }
  }

  function onPaste(event: ClipboardEvent) {
    if (event.clipboardData.files.length === 0) return;
    event.preventDefault();
    addFiles(event.clipboardData.files);
  }

  function onDrop(event: DragEvent) {
    setDragging(false);
    if (event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    addFiles(event.dataTransfer.files);
  }

  return (
    <section
      aria-label="Launch"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      className={cn(
        "rounded-xl border bg-card shadow-sm focus-within:border-foreground/30",
        dragging && "border-dashed border-foreground/60",
      )}
    >
      <textarea
        rows={3}
        value={draft.prompt}
        readOnly={busy}
        aria-label="Prompt"
        placeholder="What needs doing?"
        onChange={(e) => {
          const prompt = e.target.value;
          // "Plan first" was the old task's choice, not the next one's.
          update(prompt.trim() ? { prompt } : { prompt, start: undefined });
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        className="field-sizing-content block max-h-[50dvh] min-h-24 w-full resize-none bg-transparent px-4 pt-4 pb-2 text-[16px] leading-relaxed placeholder:text-muted-foreground focus-visible:outline-hidden"
      />

      {files.length > 0 ? (
        <ul className="flex flex-wrap gap-2 px-3 pb-2">
          {files.map((file, index) => (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: two files can share a name
              key={index}
              className="flex max-w-full items-center rounded-md bg-muted pl-3 text-xs"
            >
              <span className="truncate">{file.name}</span>
              <span className="ml-1.5 shrink-0 text-muted-foreground">
                {formatBytes(file.size)}
              </span>
              <button
                type="button"
                aria-label={`Remove ${file.name}`}
                onClick={() => changeFiles(files.filter((_, i) => i !== index))}
                className="flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-fine:size-8"
              >
                <X className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {moreOpen ? (
        <div className="grid gap-3 border-t p-3 sm:grid-cols-2 [&_input]:h-11 [&_select]:h-11 pointer-fine:[&_input]:h-9 pointer-fine:[&_select]:h-9">
          {severalOrgs ? (
            <OrgSelect
              id="launch-org"
              value={orgId ?? ""}
              onChange={(next) => update({ orgId: next })}
              markPersonal
            />
          ) : null}
          <div className="space-y-1">
            <Label htmlFor="launch-budget">Budget in dollars (optional)</Label>
            <Input
              id="launch-budget"
              inputMode="decimal"
              autoComplete="off"
              placeholder="No limit"
              value={draft.budget}
              aria-invalid={badBudget}
              onChange={(e) => update({ budget: e.target.value })}
              className={cn(
                "text-[16px] pointer-fine:text-sm",
                badBudget && "border-destructive",
              )}
            />
            <p className="text-xs text-muted-foreground">
              {badBudget
                ? "Enter an amount above 0, like 5."
                : "Counted at list price. You're asked when it runs out."}
            </p>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 border-t p-3">
        <Button
          variant="outline"
          size="touch"
          onClick={() => setRepoOpen(true)}
          className="min-w-0 flex-1 justify-start px-3 sm:max-w-64 sm:flex-none"
        >
          <GithubIcon className="size-4" />
          <span className="truncate">
            {draft.repo ? draft.repo.fullName : "Repository"}
          </span>
        </Button>
        {draft.repo ? (
          <BranchSelect
            key={draft.repo.fullName}
            repo={draft.repo}
            branch={draft.branch}
            onChange={(branch) => update({ branch })}
          />
        ) : null}
        <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
          <Button
            variant="ghost"
            size="icon"
            className="size-11 shrink-0 pointer-fine:size-9"
            aria-label="Attach files"
            title="Attach files"
            onClick={() => fileInput.current?.click()}
          >
            <Paperclip />
          </Button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              addFiles(e.target.files ?? []);
              e.target.value = "";
            }}
          />
          <Button
            variant="ghost"
            size="touch"
            aria-expanded={moreOpen}
            aria-label={severalOrgs ? "Organization and budget" : "Budget"}
            title={severalOrgs ? "Organization and budget" : "Budget"}
            onClick={() => setMoreOpen((open) => !open)}
            className={cn(
              "min-w-0 shrink px-3.5 sm:px-2.5",
              badBudget && "text-destructive",
            )}
          >
            <SlidersHorizontal />
            {orgName ? (
              <span className="hidden max-w-32 truncate text-muted-foreground sm:inline">
                {orgName}
              </span>
            ) : null}
            {budget !== undefined && !badBudget ? (
              <span className="text-muted-foreground">${budget}</span>
            ) : null}
          </Button>
          <div className="ml-auto flex shrink-0 gap-2">
            {capabilities?.coordinated ? (
              <Button
                variant={planFirst ? "default" : "outline"}
                size="touch"
                disabled={!ready}
                aria-describedby="launch-plan-hint"
                onClick={() => launch("plan")}
              >
                Plan first
              </Button>
            ) : null}
            <Button
              variant={planFirst ? "outline" : "default"}
              size="touch"
              loading={busy}
              disabled={!ready}
              title={planFirst ? undefined : "Cmd or Ctrl + Enter"}
              onClick={() => launch("go")}
            >
              {busy ? null : <Play />}
              Go
            </Button>
          </div>
        </div>
      </div>

      {capabilities?.coordinated ? (
        <p
          id="launch-plan-hint"
          aria-live="polite"
          className={cn(
            "px-3 pb-3 text-xs",
            needsRepo && !draft.repo
              ? "text-destructive"
              : "text-muted-foreground",
          )}
        >
          {needsRepo && !draft.repo
            ? "Plan first needs a repository: pick one above."
            : "Plan first: proposes a plan and builds once you approve. Needs a repository."}
        </p>
      ) : null}

      <RepoDialog
        open={repoOpen}
        onOpenChange={setRepoOpen}
        onPick={(repo, branch) => {
          update({ repo, branch });
          setRepoOpen(false);
        }}
      />
    </section>
  );
}
