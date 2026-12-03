import { useState } from "react";
import { CopyableCode } from "@/components/copyable-code";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  CLIENT_PLATFORMS,
  type ClientPlatform,
  detectPlatform,
  type KeySource,
  type SshConnection,
  setupScript,
  sshAlias,
} from "@/lib/ssh-setup";

/** The visitor's OS, changeable (setting up another machine). */
export function usePlatform() {
  return useState<ClientPlatform>(() =>
    detectPlatform(globalThis.navigator?.userAgent ?? ""),
  );
}

export function PlatformPicker({
  value,
  onChange,
}: {
  value: ClientPlatform;
  onChange: (platform: ClientPlatform) => void;
}) {
  return (
    <SegmentedControl
      options={CLIENT_PLATFORMS}
      value={value}
      onChange={onChange}
    />
  );
}

/** Where the snippet goes: PowerShell on Windows, a terminal elsewhere. */
export function shellName(platform: ClientPlatform): string {
  return platform === "windows" ? "PowerShell" : "a terminal";
}

/** The setup script for `platform`, ready to copy. */
export function SetupSnippet({
  platform,
  connection,
  source,
  onCopied,
}: {
  platform: ClientPlatform;
  connection: SshConnection;
  source: KeySource;
  onCopied?: () => void;
}) {
  return (
    <CopyableCode
      label="setup script"
      value={setupScript(platform, connection, source)}
      onCopied={onCopied}
    />
  );
}

/** What to do once set up, in one line. */
export function AfterSetupHint({ connection }: { connection: SshConnection }) {
  const alias = sshAlias(connection);
  return (
    <p className="text-xs text-muted-foreground">
      Then connect with{" "}
      <code className="font-mono">ssh &lt;sandbox-id&gt;@{alias}</code>, or open
      a sandbox in VS Code or Cursor from its page. Running the script again is
      safe: it rewrites Atelier's files in{" "}
      <code className="font-mono">~/.ssh/{alias}/</code> only.
    </p>
  );
}

/** Saves a generated private key as a download (`application/octet-stream`
 * so no browser adds a `.txt` to the name the snippet expects). */
export function downloadPrivateKey(privateKey: string, fileName: string) {
  const url = URL.createObjectURL(
    new Blob([privateKey], { type: "application/octet-stream" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
