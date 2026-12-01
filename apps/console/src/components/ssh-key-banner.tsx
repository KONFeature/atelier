import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { KeyRound, X } from "lucide-react";
import { useState } from "react";
import { sshConnectionQuery, sshKeysListQuery } from "@/api/queries/ssh-keys";
import { Button } from "@/components/ui/button";
import {
  loadDismissedSshAlert,
  type SshKeyAlert,
  saveDismissedSshAlert,
  sshKeyAlert,
} from "@/lib/ssh-keys";
import { cn } from "@/lib/utils";

function bannerCopy(alert: SshKeyAlert) {
  switch (alert.kind) {
    case "no-keys":
      return {
        title: "Set up SSH to use your own terminal and editor",
        body: "Add an SSH key to reach sandboxes with ssh, VS Code or Cursor.",
        action: "Set up SSH",
      };
    case "expired":
      return {
        title: "Your SSH keys have expired",
        body: "SSH, VS Code and Cursor can't reach your sandboxes anymore.",
        action: "Generate a new key",
      };
    case "expiring":
      return {
        title: `Your SSH key expires in ${alert.days} ${alert.days === 1 ? "day" : "days"}`,
        body: "Generate a new one to keep SSH, VS Code and Cursor access.",
        action: "Generate a new key",
      };
  }
}

/**
 * Home page nudge when the person has no working SSH key. Dismissing hides
 * it until the situation changes (see `sshKeyAlert`'s `dismissId`). Never
 * shown without an SSH gateway (local mode).
 */
export function SshKeyBanner() {
  const { data: connection } = useQuery(sshConnectionQuery());
  const { data: keys } = useQuery({
    ...sshKeysListQuery(),
    enabled: connection?.available === true,
  });
  const [dismissed, setDismissed] = useState(loadDismissedSshAlert);

  if (!connection?.available || !keys) return null;
  const alert = sshKeyAlert(keys, Date.now());
  if (!alert || alert.dismissId === dismissed) return null;
  const copy = bannerCopy(alert);

  return (
    <div
      className={cn(
        "flex items-start gap-3 rounded-xl border p-4 text-sm",
        alert.kind === "no-keys"
          ? "border-info/40 bg-info/5"
          : "border-warning/40 bg-warning/5",
      )}
    >
      <KeyRound
        className={cn(
          "mt-0.5 size-4 shrink-0",
          alert.kind === "no-keys" ? "text-info" : "text-warning",
        )}
      />
      <div className="min-w-0 flex-1 space-y-2 sm:flex sm:items-center sm:justify-between sm:gap-3 sm:space-y-0">
        <div className="min-w-0">
          <p className="font-medium">{copy.title}</p>
          <p className="text-muted-foreground">{copy.body}</p>
        </div>
        <Button asChild size="sm" variant="outline" className="shrink-0">
          <Link to="/settings/ssh-keys">{copy.action}</Link>
        </Button>
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="-mt-1 -mr-1 size-7 shrink-0"
        aria-label="Dismiss"
        onClick={() => {
          saveDismissedSshAlert(alert.dismissId);
          setDismissed(alert.dismissId);
        }}
      >
        <X />
      </Button>
    </div>
  );
}
