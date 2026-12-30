/** The launch box's unsent draft. The text and choices live in localStorage;
 * the files, too big for it, in IndexedDB. */
import { normalizeBranch } from "@atelier/spec";
import { type Static, Type } from "@sinclair/typebox";
import { Check } from "@sinclair/typebox/value";
import { repoLabel } from "./projects.ts";

const LaunchDraftSchema = Type.Object({
  /** Who wrote it: an expired session never goes through the sign-out. */
  userId: Type.String(),
  prompt: Type.String(),
  repo: Type.Optional(
    Type.Object({
      owner: Type.String(),
      name: Type.String(),
      fullName: Type.String(),
      cloneUrl: Type.String(),
      /** Unknown for a repo that isn't in the person's list. */
      defaultBranch: Type.Optional(Type.String()),
    }),
  ),
  /** Undefined for the default branch. */
  branch: Type.Optional(Type.String()),
  orgId: Type.Optional(Type.String()),
  budget: Type.String(),
  /** The task was planned first, so that is the main button. */
  start: Type.Optional(Type.Literal("plan")),
});
export type LaunchDraft = Static<typeof LaunchDraftSchema>;

const STORAGE_KEY = "atelier.launchDraft";

export function loadLaunchDraft(userId: string): LaunchDraft {
  const empty: LaunchDraft = { userId, prompt: "", budget: "" };
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? "null",
    );
    return Check(LaunchDraftSchema, parsed) && parsed.userId === userId
      ? parsed
      : empty;
  } catch {
    return empty;
  }
}

export function saveLaunchDraft(draft: LaunchDraft): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // Private mode / quota: the draft is a convenience, never an error.
  }
}

/** Fired on the window once the draft was filled from outside the box. */
export const DRAFT_FILLED = "atelier:launch-draft";

/** The repo and branch that launch a task again. */
export function startRepo(
  cloneUrl: string,
  baseBranch: string | undefined,
  listed: NonNullable<LaunchDraft["repo"]>[],
): Pick<LaunchDraft, "repo" | "branch"> {
  const fullName = repoLabel(cloneUrl);
  const [owner = "", name = fullName] = fullName.split("/");
  const found = listed.find(
    (repo) => repo.fullName.toLowerCase() === fullName.toLowerCase(),
  );
  const branch =
    baseBranch && found?.defaultBranch
      ? normalizeBranch(baseBranch, found.defaultBranch)
      : baseBranch;
  return {
    repo: found ? { ...found, cloneUrl } : { owner, name, fullName, cloneUrl },
    branch,
  };
}

/** Fill the launch box, without any files. False, and nothing changes, when it
 * holds other text or files and `replace` isn't set: the person decides. */
export async function fillLaunchDraft(
  draft: LaunchDraft,
  replace = false,
): Promise<boolean> {
  const { prompt } = loadLaunchDraft(draft.userId);
  const files = await loadDraftFiles(draft.userId);
  const other = prompt.trim() && prompt !== draft.prompt;
  if (!replace && (other || files.length > 0)) return false;
  if (files.length > 0) await saveDraftFiles(draft.userId, []);
  saveLaunchDraft(draft);
  globalThis.dispatchEvent?.(new Event(DRAFT_FILLED));
  return true;
}

/** The dollars typed: undefined when empty, NaN when not an amount. */
export function parseBudget(text: string): number | undefined {
  const trimmed = text.trim().replace(/^\$/, "").replace(",", ".");
  if (!trimmed) return undefined;
  const amount = Number(trimmed);
  return Number.isFinite(amount) && amount > 0 ? amount : Number.NaN;
}

const STORE = "files";

function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("atelier-launch", 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(STORE, mode);
      const request = run(tx.objectStore(STORE));
      tx.oncomplete = () => {
        db.close();
        resolve(request.result);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

export async function loadDraftFiles(userId: string): Promise<File[]> {
  try {
    const saved: { userId?: unknown; files?: unknown } | undefined =
      await withStore("readonly", (s) => s.get("draft"));
    return saved?.userId === userId && Array.isArray(saved.files)
      ? saved.files.filter((f) => f instanceof File)
      : [];
  } catch {
    return [];
  }
}

export async function saveDraftFiles(
  userId: string,
  files: File[],
): Promise<void> {
  try {
    await withStore("readwrite", (s) => s.put({ userId, files }, "draft"));
  } catch {
    // See saveLaunchDraft.
  }
}

/** At sign-out: the next person on this browser must not see it. */
export async function clearLaunchDraft(): Promise<void> {
  try {
    localStorage.removeItem(STORAGE_KEY);
    await withStore("readwrite", (s) => s.clear());
  } catch {
    // See saveLaunchDraft.
  }
}

/** A file's bytes as plain base64. */
export function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const dataUrl = String(reader.result);
      resolve(dataUrl.slice(dataUrl.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}
