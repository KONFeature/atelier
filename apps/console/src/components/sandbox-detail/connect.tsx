import type { SandboxBootedFrom, SandboxUrl } from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Code2, ExternalLink, KeyRound, Play } from "lucide-react";
import { useState } from "react";
import { sshConnectionQuery, sshKeysListQuery } from "@/api/queries/ssh-keys";
import { CopyableCode } from "@/components/copyable-code";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { useServiceGate } from "@/hooks/use-service-gate";
import { sshKeyAlert } from "@/lib/ssh-keys";
import {
  directSshCommand,
  editorRemoteCommand,
  editorRemoteUri,
  remoteFolders,
  sshCommand,
} from "@/lib/ssh-setup";

/** The code-server toolbox's port: VS Code in the browser, no SSH. */
const BROWSER_VSCODE_URL = "vscode";

/**
 * SSH, VS Code and Cursor access to a sandbox through the gateway. Hidden
 * where there's no gateway (local mode). Editors install their own server
 * over SSH: nothing is needed in the sandbox.
 */
export function ConnectSection({
  sandboxId,
  urls,
  bootedFrom,
}: {
  sandboxId: string;
  urls: SandboxUrl[];
  bootedFrom?: SandboxBootedFrom;
}) {
  const { data: connection } = useQuery(sshConnectionQuery());
  const { data: keys } = useQuery(sshKeysListQuery());
  const folders = remoteFolders(Object.keys(bootedFrom?.repoHeads ?? {}));
  const [folder, setFolder] = useState(folders[0] ?? "/home/dev");

  if (!connection?.available) return null;
  const keyAlert = keys ? sshKeyAlert(keys, Date.now()) : null;
  const noWorkingKey =
    keyAlert?.kind === "no-keys" || keyAlert?.kind === "expired";

  return (
    <Card>
      <CardHeader>
        <CardTitle>Connect</CardTitle>
        <CardDescription>
          From your terminal, VS Code or Cursor, over SSH.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {noWorkingKey ? (
          <div className="flex flex-col gap-2 rounded-md border border-dashed p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
            <span className="text-muted-foreground">
              You need an SSH key first: it takes a minute.
            </span>
            <Button asChild size="sm" variant="outline">
              <Link to="/settings/ssh-keys">
                <KeyRound />
                Set up SSH
              </Link>
            </Button>
          </div>
        ) : null}

        <div className="flex flex-wrap items-end gap-2">
          {folders.length > 1 ? (
            <div className="min-w-48 space-y-1">
              <Label htmlFor="connect-folder">Folder</Label>
              <NativeSelect
                id="connect-folder"
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
              >
                {folders.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </NativeSelect>
            </div>
          ) : null}
          <Button asChild variant="outline">
            <a href={editorRemoteUri("vscode", connection, sandboxId, folder)}>
              <Code2 />
              Open in VS Code
            </a>
          </Button>
          <Button asChild variant="outline">
            <a href={editorRemoteUri("cursor", connection, sandboxId, folder)}>
              <Code2 />
              Open in Cursor
            </a>
          </Button>
          <BrowserVsCodeButton
            sandboxId={sandboxId}
            url={urls.find((u) => u.name === BROWSER_VSCODE_URL)}
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">SSH</p>
            <CopyableCode
              label="SSH command"
              value={sshCommand(connection, sandboxId)}
            />
          </div>
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">VS Code CLI</p>
            <CopyableCode
              label="VS Code command"
              value={editorRemoteCommand(connection, sandboxId, folder)}
            />
          </div>
        </div>
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">
            Without the setup snippet (asks you to trust the host key once)
          </p>
          <CopyableCode
            label="direct SSH command"
            value={directSshCommand(connection, sandboxId)}
          />
        </div>

        <p className="text-xs text-muted-foreground">
          {keyAlert?.kind === "expiring"
            ? `Your SSH key expires in ${keyAlert.days} days. `
            : ""}
          The commands and buttons above rely on the{" "}
          <Link to="/settings/ssh-keys" className="underline">
            SSH setup
          </Link>
          . Connecting wakes a paused sandbox. The first editor connection
          installs its server in the sandbox (about a minute), and an editor
          window left open on its own doesn't keep the sandbox awake.
        </p>
      </CardContent>
    </Card>
  );
}

/** VS Code in the browser (code-server toolbox), when the sandbox has it. */
function BrowserVsCodeButton({
  sandboxId,
  url,
}: {
  sandboxId: string;
  url: SandboxUrl | undefined;
}) {
  const gate = useServiceGate(sandboxId, url);
  if (!url) return null;
  if (gate.canMount) {
    return (
      <Button asChild variant="ghost">
        <a href={url.url} target="_blank" rel="noreferrer">
          <ExternalLink />
          VS Code in the browser
        </a>
      </Button>
    );
  }
  return (
    <Button variant="ghost" loading={gate.starting} onClick={gate.start}>
      <Play />
      Start VS Code in the browser
    </Button>
  );
}
