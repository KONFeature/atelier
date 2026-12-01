/**
 * Copy-paste SSH setup for the gateway: the shell snippets the SSH keys page
 * shows (macOS, Linux, Windows), and the commands and editor links of a
 * sandbox's Connect card.
 *
 * Everything Atelier writes lives in its own folder, `~/.ssh/atelier/`
 * (key, `known_hosts`, `config`), and `~/.ssh/config` only gets one
 * `Include` line, at the top (an `Include` placed after a `Host` block would
 * only apply to that block). Running a snippet again rewrites Atelier's
 * files, so a changed host, port or host key is picked up, and never adds a
 * second `Include`.
 *
 * The macOS and Linux snippets avoid `#` comments: zsh, macOS's default
 * shell, doesn't treat them as comments at an interactive prompt.
 */
import type { SandboxUrl } from "@atelier/spec";

export type ClientPlatform = "macos" | "linux" | "windows";

export const CLIENT_PLATFORMS: readonly {
  value: ClientPlatform;
  label: string;
}[] = [
  { value: "macos", label: "macOS" },
  { value: "linux", label: "Linux" },
  { value: "windows", label: "Windows" },
];

/** The `Host` alias the setup adds: `ssh <sandbox-id>@atelier`. */
const SSH_HOST_ALIAS = "atelier";

/** Where the setup puts the private key, as written in the SSH config (`~`
 * is expanded by OpenSSH on every platform, Windows included). */
export const DEFAULT_KEY_PATH = "~/.ssh/atelier/id_ed25519";

const ATELIER_CONFIG = "~/.ssh/atelier/config";
const INCLUDE_LINE = `Include ${ATELIER_CONFIG}`;

/** What the server answers on `GET /api/ssh-keys/connection`. */
export interface SshConnection {
  host: string;
  port: number;
  hostKeys: string[];
}

/** How the private key gets to `~/.ssh/atelier/id_ed25519`, if at all. */
export type KeySource =
  /** Generated in the browser and downloaded: move it from Downloads. */
  | { kind: "download"; fileName: string }
  /** Generated in the browser, written by the snippet itself. */
  | { kind: "inline"; privateKey: string }
  /** Already on this machine (the person's own key) at `path`. */
  | { kind: "existing"; path?: string };

/** Guess the visitor's OS from the user agent (Linux when unsure). */
export function detectPlatform(userAgent: string): ClientPlatform {
  if (/Windows/i.test(userAgent)) return "windows";
  if (/Mac OS X|Macintosh/i.test(userAgent)) return "macos";
  return "linux";
}

/** `known_hosts` lines pinning the gateway's host key(s). A non-22 port is
 * written `[host]:port`, the way OpenSSH looks it up. */
export function knownHostsLines(connection: SshConnection): string[] {
  const host =
    connection.port === 22
      ? connection.host
      : `[${connection.host}]:${connection.port}`;
  return connection.hostKeys.map((key) => `${host} ${key}`);
}

/** An SSH config value, quoted when it has spaces (`IdentityFile` paths). */
function configValue(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}

/** The `Host atelier` block written to `~/.ssh/atelier/config`. */
export function sshConfigBlock(
  connection: SshConnection,
  keyPath = DEFAULT_KEY_PATH,
): string {
  return [
    `Host ${SSH_HOST_ALIAS}`,
    `  HostName ${connection.host}`,
    `  Port ${connection.port}`,
    `  IdentityFile ${configValue(keyPath)}`,
    "  IdentitiesOnly yes",
    "  UserKnownHostsFile ~/.ssh/atelier/known_hosts",
    "  StrictHostKeyChecking yes",
  ].join("\n");
}

function keyPathOf(source: KeySource): string {
  return source.kind === "existing"
    ? source.path?.trim() || DEFAULT_KEY_PATH
    : DEFAULT_KEY_PATH;
}

/** A single-quoted POSIX shell word. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function posixKeyStep(platform: ClientPlatform, source: KeySource): string[] {
  const key = "~/.ssh/atelier/id_ed25519";
  if (source.kind === "download") {
    const move = (from: string) =>
      `mv ${from} ${key} && chmod 600 ${key} || echo "Move the downloaded key to ${key}"`;
    if (platform !== "linux") return [move(`~/Downloads/${source.fileName}`)];
    // The XDG Downloads folder may be localized (~/Téléchargements); where
    // it isn't configured, xdg-user-dir prints $HOME: then ~/Downloads.
    return [
      `dl="$(xdg-user-dir DOWNLOAD 2>/dev/null)/${source.fileName}"; [ -f "$dl" ] || dl=~/Downloads/${source.fileName}`,
      move(`"$dl"`),
    ];
  }
  if (source.kind === "inline") {
    return [
      `touch ${key} && chmod 600 ${key}`,
      `cat > ${key} <<'EOF'`,
      source.privateKey.trimEnd(),
      "EOF",
    ];
  }
  return [];
}

function posixScript(
  platform: ClientPlatform,
  connection: SshConnection,
  source: KeySource,
): string {
  const knownHosts = knownHostsLines(connection).map(shQuote).join(" ");
  return [
    "mkdir -p ~/.ssh/atelier && chmod 700 ~/.ssh ~/.ssh/atelier",
    ...posixKeyStep(platform, source),
    `printf '%s\\n' ${knownHosts} > ~/.ssh/atelier/known_hosts`,
    `cat > ${ATELIER_CONFIG} <<'EOF'`,
    sshConfigBlock(connection, keyPathOf(source)),
    "EOF",
    "touch ~/.ssh/config && chmod 600 ~/.ssh/config",
    `if ! grep -qxF '${INCLUDE_LINE}' ~/.ssh/config; then`,
    "  cp ~/.ssh/config ~/.ssh/atelier/config.backup",
    `  { printf '%s\\n\\n' '${INCLUDE_LINE}'; cat ~/.ssh/atelier/config.backup; } > ~/.ssh/config`,
    "fi",
  ].join("\n");
}

/** A single-quoted PowerShell string. */
function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Writes `text` + a newline to `pathExpr` as UTF-8 without a BOM (Windows
 * PowerShell 5.1's `Set-Content`/`Out-File` would write ANSI or UTF-16). */
function psWrite(pathExpr: string, hereString: string): string[] {
  return [`[IO.File]::WriteAllText(${pathExpr}, @'`, hereString, `'@ + "\`n")`];
}

function windowsKeyStep(source: KeySource): string[] {
  if (source.kind === "download") {
    return [
      `Move-Item -Force (Join-Path $HOME ${psQuote(`Downloads\\${source.fileName}`)}) $key`,
      ...windowsLockKey(),
    ];
  }
  if (source.kind === "inline") {
    return [
      ...psWrite("$key", source.privateKey.trimEnd()),
      ...windowsLockKey(),
    ];
  }
  return [];
}

/** OpenSSH for Windows refuses a private key other accounts can read. */
function windowsLockKey(): string[] {
  return [
    `icacls $key /inheritance:r /grant:r "$($env:USERNAME):F" | Out-Null`,
  ];
}

function windowsScript(connection: SshConnection, source: KeySource): string {
  return [
    `$dir = Join-Path $HOME '.ssh\\atelier'`,
    "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
    "$key = Join-Path $dir 'id_ed25519'",
    ...windowsKeyStep(source),
    ...psWrite(
      "(Join-Path $dir 'known_hosts')",
      knownHostsLines(connection).join("\n"),
    ),
    ...psWrite(
      "(Join-Path $dir 'config')",
      sshConfigBlock(connection, keyPathOf(source)),
    ),
    "$cfg = Join-Path $HOME '.ssh\\config'",
    `$inc = ${psQuote(INCLUDE_LINE)}`,
    "$cur = if (Test-Path $cfg) { [IO.File]::ReadAllText($cfg) } else { '' }",
    "if (($cur -split '\\r?\\n') -notcontains $inc) {",
    '  [IO.File]::WriteAllText($cfg, "$inc`n`n$cur")',
    "}",
  ].join("\n");
}

/** The whole setup to paste in a terminal (PowerShell on Windows). */
export function setupScript(
  platform: ClientPlatform,
  connection: SshConnection,
  source: KeySource,
): string {
  return platform === "windows"
    ? windowsScript(connection, source)
    : posixScript(platform, connection, source);
}

/** Create a key on this machine and print or copy its public half, to
 * paste in the console (the "use my own key" path). ssh-keygen asks for an
 * optional passphrase. */
export function ownKeyCommands(platform: ClientPlatform): string {
  if (platform === "windows") {
    return [
      "New-Item -ItemType Directory -Force -Path (Join-Path $HOME '.ssh\\atelier') | Out-Null",
      `ssh-keygen -t ed25519 -C atelier -f (Join-Path $HOME '.ssh\\atelier\\id_ed25519')`,
      "Get-Content (Join-Path $HOME '.ssh\\atelier\\id_ed25519.pub') | Set-Clipboard",
    ].join("\n");
  }
  return [
    "mkdir -p ~/.ssh/atelier && chmod 700 ~/.ssh ~/.ssh/atelier",
    "ssh-keygen -t ed25519 -C atelier -f ~/.ssh/atelier/id_ed25519",
    platform === "macos"
      ? "pbcopy < ~/.ssh/atelier/id_ed25519.pub"
      : "cat ~/.ssh/atelier/id_ed25519.pub",
  ].join("\n");
}

/** A download name unique per key, so an older download left in the folder
 * never gets picked up (the browser would rename the new one instead). */
export function privateKeyFileName(suffix: string): string {
  return `atelier-${suffix}_ed25519`;
}

/** `atelier-my-laptop`: the generated key's comment, from its name. */
export function keyComment(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug ? `atelier-${slug}` : "atelier";
}

// ── a sandbox's Connect card ───────────────────────────────────────────────

/** Through the `atelier` alias the setup adds. */
export function sshCommand(sandboxId: string): string {
  return `ssh ${sandboxId}@${SSH_HOST_ALIAS}`;
}

/** Without the setup: the gateway's address in full. */
export function directSshCommand(
  connection: SshConnection,
  sandboxId: string,
): string {
  const port = connection.port === 22 ? "" : `-p ${connection.port} `;
  return `ssh ${port}${sandboxId}@${connection.host}`;
}

export type RemoteEditor = "vscode" | "cursor";

/** Opens the desktop editor on `folder` over Remote-SSH (via the alias). */
export function editorRemoteUri(
  editor: RemoteEditor,
  sandboxId: string,
  folder: string,
): string {
  return `${editor}://vscode-remote/ssh-remote+${sandboxId}@${SSH_HOST_ALIAS}${folder}`;
}

/** `code --remote …`, the CLI equivalent of `editorRemoteUri`. */
export function editorRemoteCommand(sandboxId: string, folder: string) {
  return `code --remote ssh-remote+${sandboxId}@${SSH_HOST_ALIAS} ${folder}`;
}

const SANDBOX_HOME = "/home/dev";

/** Folders worth opening in an editor: each cloned repo (clone paths are
 * relative to the home), then the home itself. */
export function remoteFolders(clonePaths: readonly string[]): string[] {
  const repos = clonePaths.map((path) =>
    path.startsWith("/")
      ? path
      : `${SANDBOX_HOME}/${path.replace(/^\.\//, "")}`,
  );
  return [...new Set([...repos, SANDBOX_HOME])];
}

/** The runtime lists an `ssh` entry among a sandbox's URLs (a command, not a
 * web page); the Connect card shows it instead. */
export function webUrls(urls: readonly SandboxUrl[]): SandboxUrl[] {
  return urls.filter((url) => url.name !== "ssh");
}
