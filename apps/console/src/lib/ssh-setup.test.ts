/**
 * The setup snippets are run for real, in a throwaway HOME, by the shells
 * people paste them into: bash and zsh (macOS, Linux), and PowerShell when
 * it's installed (it is on GitHub's Ubuntu runners).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientPlatform,
  detectPlatform,
  directSshCommand,
  editorRemoteCommand,
  editorRemoteUri,
  type KeySource,
  keyComment,
  knownHostsLines,
  ownKeyCommands,
  remoteFolders,
  type SshConnection,
  setupScript,
  sshCommand,
  sshConfigBlock,
  webUrls,
} from "./ssh-setup.ts";

/** A server that names no alias (older than the setting): `atelier`. */
const CONNECTION: SshConnection = {
  host: "ssh.example.test",
  port: 2200,
  hostKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGatewayKey"],
};
/** A second server, with its own alias. */
const WORK: SshConnection = {
  host: "ssh.work.test",
  port: 22,
  hostKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWorkGatewayKey"],
  alias: "atelier-work",
};
const PRIVATE_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n";
const INCLUDE = "Include ~/.ssh/atelier/config";
const WORK_INCLUDE = "Include ~/.ssh/atelier-work/config";

const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) {
    await rm(home, { recursive: true, force: true });
  }
});

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "atelier-ssh-setup-"));
  homes.push(home);
  return home;
}

async function run(cmd: string[], home: string, binDir?: string) {
  const path = process.env.PATH ?? "/usr/bin:/bin";
  const proc = Bun.spawn(cmd, {
    env: { PATH: binDir ? `${binDir}:${path}` : path, HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

const read = (home: string, path: string) => readFile(join(home, path), "utf8");
const mode = async (home: string, path: string) =>
  (await stat(join(home, path))).mode & 0o777;

describe("detectPlatform", () => {
  test("macOS, Windows, else Linux", () => {
    expect(
      detectPlatform(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      ),
    ).toBe("macos");
    expect(
      detectPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140"),
    ).toBe("windows");
    expect(detectPlatform("Mozilla/5.0 (X11; Linux x86_64) Firefox/140")).toBe(
      "linux",
    );
  });
});

describe("snippet pieces", () => {
  test("known_hosts brackets a non-22 port", () => {
    expect(knownHostsLines(CONNECTION)).toEqual([
      "[ssh.example.test]:2200 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGatewayKey",
    ]);
    expect(knownHostsLines({ ...CONNECTION, port: 22 })).toEqual([
      "ssh.example.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGatewayKey",
    ]);
  });

  test("the config block quotes a key path with spaces", () => {
    expect(sshConfigBlock(CONNECTION, "~/My Keys/id")).toContain(
      '  IdentityFile "~/My Keys/id"',
    );
  });

  test("the direct command omits -p on port 22", () => {
    expect(directSshCommand(CONNECTION, "abc")).toBe(
      "ssh -p 2200 abc@ssh.example.test",
    );
    expect(directSshCommand({ ...CONNECTION, port: 22 }, "abc")).toBe(
      "ssh abc@ssh.example.test",
    );
  });

  test("the Connect commands and editor links use the alias", () => {
    expect(sshCommand(CONNECTION, "abc")).toBe("ssh abc@atelier");
    expect(sshCommand(WORK, "abc")).toBe("ssh abc@atelier-work");
    expect(editorRemoteUri("cursor", CONNECTION, "abc", "/home/dev/app")).toBe(
      "cursor://vscode-remote/ssh-remote+abc@atelier/home/dev/app",
    );
    expect(editorRemoteUri("vscode", WORK, "abc", "/home/dev/app")).toBe(
      "vscode://vscode-remote/ssh-remote+abc@atelier-work/home/dev/app",
    );
    expect(editorRemoteCommand(WORK, "abc", "/home/dev")).toBe(
      "code --remote ssh-remote+abc@atelier-work /home/dev",
    );
  });

  test("the config block is the alias's, in its own folder", () => {
    expect(sshConfigBlock(WORK)).toBe(
      [
        "Host atelier-work",
        "  HostName ssh.work.test",
        "  Port 22",
        "  IdentityFile ~/.ssh/atelier-work/id_ed25519",
        "  IdentitiesOnly yes",
        "  UserKnownHostsFile ~/.ssh/atelier-work/known_hosts",
        "  StrictHostKeyChecking yes",
      ].join("\n"),
    );
    expect(ownKeyCommands("linux", "atelier-work")).toBe(
      [
        "mkdir -p ~/.ssh/atelier-work && chmod 700 ~/.ssh ~/.ssh/atelier-work",
        "ssh-keygen -t ed25519 -C atelier-work -f ~/.ssh/atelier-work/id_ed25519",
        "cat ~/.ssh/atelier-work/id_ed25519.pub",
      ].join("\n"),
    );
  });

  test("folders", () => {
    expect(remoteFolders(["app", "./lib", "/srv/x", "app"])).toEqual([
      "/home/dev/app",
      "/home/dev/lib",
      "/srv/x",
      "/home/dev",
    ]);
  });

  test("key comments are slugs", () => {
    expect(keyComment("My MacBook Pro!")).toBe("atelier-my-macbook-pro");
    expect(keyComment("  ")).toBe("atelier");
  });

  test("the ssh entry isn't a web URL", () => {
    expect(
      webUrls([
        { name: "ssh", url: "ssh abc@ssh.example.test -p 2200" },
        { name: "vscode", url: "https://vscode-abc.example.test" },
      ]).map((u) => u.name),
    ).toEqual(["vscode"]);
  });
});

const SHELLS = [
  ["bash", "--noprofile", "--norc", "-c"],
  ["zsh", "-f", "-c"],
].filter(([shell]) => shell && Bun.which(shell) !== null);

describe.each(SHELLS)("the %s snippet", (...shell) => {
  const runScript = (
    home: string,
    source: KeySource,
    platform: ClientPlatform = "macos",
    binDir?: string,
    connection = CONNECTION,
  ) => run([...shell, setupScript(platform, connection, source)], home, binDir);

  test("writes the inline key, known_hosts, config and one Include", async () => {
    const home = await tempHome();
    await mkdir(join(home, ".ssh"));
    await writeFile(join(home, ".ssh/config"), "Host other\n  User me\n");

    const source: KeySource = { kind: "inline", privateKey: PRIVATE_KEY };
    expect((await runScript(home, source)).code).toBe(0);
    expect((await runScript(home, source)).code).toBe(0);

    expect(await read(home, ".ssh/atelier/id_ed25519")).toBe(PRIVATE_KEY);
    expect(await mode(home, ".ssh/atelier/id_ed25519")).toBe(0o600);
    expect(await mode(home, ".ssh/atelier")).toBe(0o700);
    expect(await read(home, ".ssh/atelier/known_hosts")).toBe(
      `${knownHostsLines(CONNECTION).join("\n")}\n`,
    );
    expect(await read(home, ".ssh/atelier/config")).toBe(
      `${sshConfigBlock(CONNECTION)}\n`,
    );
    // Prepended once, before the existing Host blocks, which are kept.
    expect(await read(home, ".ssh/config")).toBe(
      `${INCLUDE}\n\nHost other\n  User me\n`,
    );
  });

  // Linux asks `xdg-user-dir` (faked here): absent, unconfigured (it then
  // prints $HOME), or a localized folder.
  const DOWNLOAD_CASES: {
    name: string;
    platform: ClientPlatform;
    xdgUserDir?: string;
    folder: string;
  }[] = [
    { name: "macOS", platform: "macos", folder: "Downloads" },
    {
      name: "Linux without xdg-user-dir",
      platform: "linux",
      xdgUserDir: "exit 1",
      folder: "Downloads",
    },
    {
      name: "Linux, XDG dirs unconfigured",
      platform: "linux",
      xdgUserDir: 'echo "$HOME"',
      folder: "Downloads",
    },
    {
      name: "Linux, localized XDG Downloads",
      platform: "linux",
      xdgUserDir: 'echo "$HOME/Téléchargements"',
      folder: "Téléchargements",
    },
  ];

  test.each(DOWNLOAD_CASES)("moves the downloaded key ($name)", async (c) => {
    const home = await tempHome();
    let binDir: string | undefined;
    if (c.xdgUserDir) {
      binDir = join(home, "bin");
      await mkdir(binDir);
      await writeFile(
        join(binDir, "xdg-user-dir"),
        `#!/bin/sh\n${c.xdgUserDir}\n`,
        { mode: 0o755 },
      );
    }
    const downloaded = join(home, c.folder, "atelier-x1_ed25519");
    await mkdir(join(home, c.folder));
    await writeFile(downloaded, PRIVATE_KEY);

    const source: KeySource = {
      kind: "download",
      fileName: "atelier-x1_ed25519",
    };
    const { code, stdout } = await runScript(home, source, c.platform, binDir);
    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(await read(home, ".ssh/atelier/id_ed25519")).toBe(PRIVATE_KEY);
    expect(await mode(home, ".ssh/atelier/id_ed25519")).toBe(0o600);
    expect(await lstat(downloaded).catch(() => null)).toBeNull();
    // No ~/.ssh/config before: it is created with the Include only.
    expect(await read(home, ".ssh/config")).toBe(`${INCLUDE}\n\n`);
  });

  test("says where the key goes when the download isn't found", async () => {
    const home = await tempHome();
    const source: KeySource = { kind: "download", fileName: "missing" };
    const { stdout } = await runScript(home, source, "linux");
    expect(stdout).toBe(
      "Move the downloaded key to ~/.ssh/atelier/id_ed25519\n",
    );
  });

  test("an existing key is left alone, and its path goes in the config", async () => {
    const home = await tempHome();
    const source: KeySource = { kind: "existing", path: "~/.ssh/id_work" };
    expect((await runScript(home, source)).code).toBe(0);
    expect(
      await lstat(join(home, ".ssh/atelier/id_ed25519")).catch(() => null),
    ).toBeNull();
    expect(await read(home, ".ssh/atelier/config")).toContain(
      "  IdentityFile ~/.ssh/id_work\n",
    );
  });

  test("a second server's alias sets up beside the first", async () => {
    const home = await tempHome();
    const source: KeySource = { kind: "inline", privateKey: PRIVATE_KEY };
    const work = () => runScript(home, source, "linux", undefined, WORK);
    expect((await runScript(home, source)).code).toBe(0);
    expect((await work()).code).toBe(0);
    expect((await work()).code).toBe(0);

    expect(await read(home, ".ssh/atelier-work/id_ed25519")).toBe(PRIVATE_KEY);
    expect(await mode(home, ".ssh/atelier-work")).toBe(0o700);
    expect(await read(home, ".ssh/atelier-work/known_hosts")).toBe(
      `${knownHostsLines(WORK).join("\n")}\n`,
    );
    expect(await read(home, ".ssh/atelier-work/config")).toBe(
      `${sshConfigBlock(WORK)}\n`,
    );
    // The first server's files are untouched.
    expect(await read(home, ".ssh/atelier/config")).toBe(
      `${sshConfigBlock(CONNECTION)}\n`,
    );
    // One Include each, the newest on top.
    expect(await read(home, ".ssh/config")).toBe(
      `${WORK_INCLUDE}\n\n${INCLUDE}\n\n`,
    );
  });

  test("a symlinked ~/.ssh/config stays a symlink", async () => {
    const home = await tempHome();
    await mkdir(join(home, ".ssh"));
    await mkdir(join(home, "dotfiles"));
    await writeFile(join(home, "dotfiles/ssh_config"), "Host x\n");
    await symlink(join(home, "dotfiles/ssh_config"), join(home, ".ssh/config"));

    expect((await runScript(home, { kind: "existing" })).code).toBe(0);
    expect(await readlink(join(home, ".ssh/config"))).toBe(
      join(home, "dotfiles/ssh_config"),
    );
    expect(await read(home, "dotfiles/ssh_config")).toBe(
      `${INCLUDE}\n\nHost x\n`,
    );
  });
});

test.skipIf(Bun.which("ssh") === null)(
  "OpenSSH accepts the config blocks, each under its alias",
  async () => {
    const home = await tempHome();
    await writeFile(
      join(home, "config"),
      `${sshConfigBlock(CONNECTION)}\n${sshConfigBlock(WORK)}\n`,
    );
    const resolve = (target: string) =>
      run(["ssh", "-G", "-F", join(home, "config"), target], home);

    const first = await resolve("abc@atelier");
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("hostname ssh.example.test\n");
    expect(first.stdout).toContain("port 2200\n");
    expect(first.stdout).toContain("user abc\n");
    expect(first.stdout).toContain("identitiesonly yes\n");
    expect(first.stdout).toContain("stricthostkeychecking true\n");

    const work = await resolve("abc@atelier-work");
    expect(work.code).toBe(0);
    expect(work.stdout).toContain("hostname ssh.work.test\n");
    expect(work.stdout).toContain("port 22\n");
    expect(work.stdout).toContain("/.ssh/atelier-work/known_hosts");
  },
);

describe.skipIf(Bun.which("pwsh") === null)("the PowerShell snippet", () => {
  const runScript = (
    home: string,
    source: KeySource,
    connection = CONNECTION,
  ) =>
    run(
      [
        "pwsh",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        setupScript("windows", connection, source),
      ],
      home,
    );

  test("writes the key, known_hosts, config and one Include", async () => {
    const home = await tempHome();
    await mkdir(join(home, ".ssh"));
    await writeFile(join(home, ".ssh/config"), "Host other\n");

    // `icacls` is Windows-only: its failure here is expected and ignored.
    const source: KeySource = { kind: "inline", privateKey: PRIVATE_KEY };
    await runScript(home, source);
    await runScript(home, source);

    expect(await read(home, ".ssh/atelier/id_ed25519")).toBe(PRIVATE_KEY);
    expect(await read(home, ".ssh/atelier/known_hosts")).toBe(
      `${knownHostsLines(CONNECTION).join("\n")}\n`,
    );
    expect(await read(home, ".ssh/atelier/config")).toBe(
      `${sshConfigBlock(CONNECTION)}\n`,
    );
    expect(await read(home, ".ssh/config")).toBe(`${INCLUDE}\n\nHost other\n`);
  }, 30_000);

  test("moves the downloaded key", async () => {
    const home = await tempHome();
    await mkdir(join(home, "Downloads"));
    await writeFile(join(home, "Downloads/atelier-x1_ed25519"), PRIVATE_KEY);
    await runScript(home, { kind: "download", fileName: "atelier-x1_ed25519" });
    expect(await read(home, ".ssh/atelier/id_ed25519")).toBe(PRIVATE_KEY);
    expect(await read(home, ".ssh/config")).toBe(`${INCLUDE}\n\n`);
  }, 30_000);

  test("a second server's alias sets up beside the first", async () => {
    const home = await tempHome();
    const source: KeySource = { kind: "inline", privateKey: PRIVATE_KEY };
    await runScript(home, source);
    await runScript(home, source, WORK);
    await runScript(home, source, WORK);
    expect(await read(home, ".ssh/atelier-work/config")).toBe(
      `${sshConfigBlock(WORK)}\n`,
    );
    expect(await read(home, ".ssh/atelier/config")).toBe(
      `${sshConfigBlock(CONNECTION)}\n`,
    );
    expect(await read(home, ".ssh/config")).toBe(
      `${WORK_INCLUDE}\n\n${INCLUDE}\n\n`,
    );
  }, 30_000);
});
