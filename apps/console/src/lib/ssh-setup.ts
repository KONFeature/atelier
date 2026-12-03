/**
 * Copy-paste SSH setup for the gateway: the shell snippets the SSH keys page
 * shows (macOS, Linux, Windows), and the commands and editor links of a
 * sandbox's Connect card.
 *
 * The server names the `Host` alias (`domain.ssh.alias`, default
 * `atelier`): `ssh <sandbox-id>@<alias>`. Everything the setup writes lives
 * in that alias's own folder, `~/.ssh/<alias>/` (key, `known_hosts`,
 * `config`), so two servers with their own aliases set up side by side, and
 * `~/.ssh/config` only gets one `Include` line per alias, at the top (an
 * `Include` placed after a `Host` block would only apply to that block).
 * Running a snippet again rewrites that folder's files, so a changed host,
 * port or host key is picked up, and never adds a second `Include`.
 *
 * The alias goes unquoted into shell lines (`~` must stay outside quotes to
 * expand): the server only accepts letters, digits, `.`, `_` and `-`.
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

/** The alias of a server that doesn't name one (an older server). */
export const DEFAULT_SSH_ALIAS = "atelier";

/** What the server answers on `GET /api/ssh-keys/connection`. */
export interface SshConnection {
  host: string;
  port: number;
  hostKeys: string[];
  /** The `Host` alias: `ssh <sandbox-id>@<alias>`. Absent from servers
   * older than the setting. */
  alias?: string;
}

/** The alias the setup writes and the Connect commands use. */
export function sshAlias(connection?: Pick<SshConnection, "alias">): string {
  return connection?.alias || DEFAULT_SSH_ALIAS;
}

/** The setup's folder for an alias, as written in the SSH config and the
 * scripts (`~` is expanded by OpenSSH on every platform, Windows included). */
function sshDir(alias: string): string {
  return `~/.ssh/${alias}`;
}

/** Where the setup puts the private key. */
export function defaultKeyPath(alias: string): string {
  return `${sshDir(alias)}/id_ed25519`;
}

function includeLine(alias: string): string {
  return `Include ${sshDir(alias)}/config`;
}

/** How the private key gets to `~/.ssh/<alias>/id_ed25519`, if at all. */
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

/** The `Host <alias>` block written to `~/.ssh/<alias>/config`. */
export function sshConfigBlock(
  connection: SshConnection,
  keyPath = defaultKeyPath(sshAlias(connection)),
): string {
  const alias = sshAlias(connection);
  return [
    `Host ${alias}`,
    `  HostName ${connection.host}`,
    `  Port ${connection.port}`,
    `  IdentityFile ${configValue(keyPath)}`,
    "  IdentitiesOnly yes",
    `  UserKnownHostsFile ${sshDir(alias)}/known_hosts`,
    "  StrictHostKeyChecking yes",
  ].join("\n");
}

function keyPathOf(source: KeySource, alias: string): string {
  return source.kind === "existing"
    ? source.path?.trim() || defaultKeyPath(alias)
    : defaultKeyPath(alias);
}

/** A single-quoted POSIX shell word. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function posixKeyStep(
  platform: ClientPlatform,
  source: KeySource,
  alias: string,
): string[] {
  const key = defaultKeyPath(alias);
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
  const alias = sshAlias(connection);
  const dir = sshDir(alias);
  const include = includeLine(alias);
  const knownHosts = knownHostsLines(connection).map(shQuote).join(" ");
  return [
    `mkdir -p ${dir} && chmod 700 ~/.ssh ${dir}`,
    ...posixKeyStep(platform, source, alias),
    `printf '%s\\n' ${knownHosts} > ${dir}/known_hosts`,
    `cat > ${dir}/config <<'EOF'`,
    sshConfigBlock(connection, keyPathOf(source, alias)),
    "EOF",
    "touch ~/.ssh/config && chmod 600 ~/.ssh/config",
    `if ! grep -qxF '${include}' ~/.ssh/config; then`,
    `  cp ~/.ssh/config ${dir}/config.backup`,
    `  { printf '%s\\n\\n' '${include}'; cat ${dir}/config.backup; } > ~/.ssh/config`,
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
  const alias = sshAlias(connection);
  return [
    `$dir = Join-Path $HOME ${psQuote(`.ssh\\${alias}`)}`,
    "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
    "$key = Join-Path $dir 'id_ed25519'",
    ...windowsKeyStep(source),
    ...psWrite(
      "(Join-Path $dir 'known_hosts')",
      knownHostsLines(connection).join("\n"),
    ),
    ...psWrite(
      "(Join-Path $dir 'config')",
      sshConfigBlock(connection, keyPathOf(source, alias)),
    ),
    "$cfg = Join-Path $HOME '.ssh\\config'",
    `$inc = ${psQuote(includeLine(alias))}`,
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
export function ownKeyCommands(
  platform: ClientPlatform,
  alias: string,
): string {
  if (platform === "windows") {
    const dir = `.ssh\\${alias}`;
    return [
      `New-Item -ItemType Directory -Force -Path (Join-Path $HOME ${psQuote(dir)}) | Out-Null`,
      `ssh-keygen -t ed25519 -C ${alias} -f (Join-Path $HOME ${psQuote(`${dir}\\id_ed25519`)})`,
      `Get-Content (Join-Path $HOME ${psQuote(`${dir}\\id_ed25519.pub`)}) | Set-Clipboard`,
    ].join("\n");
  }
  const dir = sshDir(alias);
  const key = defaultKeyPath(alias);
  return [
    `mkdir -p ${dir} && chmod 700 ~/.ssh ${dir}`,
    `ssh-keygen -t ed25519 -C ${alias} -f ${key}`,
    platform === "macos" ? `pbcopy < ${key}.pub` : `cat ${key}.pub`,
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

/** Through the alias the setup adds. */
export function sshCommand(
  connection: SshConnection,
  sandboxId: string,
): string {
  return `ssh ${sandboxId}@${sshAlias(connection)}`;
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
  connection: SshConnection,
  sandboxId: string,
  folder: string,
): string {
  return `${editor}://vscode-remote/ssh-remote+${sandboxId}@${sshAlias(connection)}${folder}`;
}

/** `code --remote …`, the CLI equivalent of `editorRemoteUri`. */
export function editorRemoteCommand(
  connection: SshConnection,
  sandboxId: string,
  folder: string,
) {
  return `code --remote ssh-remote+${sandboxId}@${sshAlias(connection)} ${folder}`;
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
