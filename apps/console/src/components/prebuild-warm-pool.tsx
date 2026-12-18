import type { PrebuildWarmPool } from "@atelier/spec";
import { useQuery } from "@tanstack/react-query";
import { Flame } from "lucide-react";
import { useState } from "react";
import { organizationsListQuery } from "@/api/queries/organizations";
import { useSetWarmPool } from "@/api/queries/prebuilds";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";

/** A recipe's warm pool on its row: ready out of target, and what boots. */
export function WarmPoolBadge({ pool }: { pool: PrebuildWarmPool }) {
  if (pool.size === 0 && pool.ready + pool.booting === 0) return null;
  const dormant = pool.size > 0 && pool.target === 0;
  const failed = pool.bootFailures;
  return (
    <Badge
      variant="outline"
      title={
        failed
          ? failed.retryAt
            ? `${failed.count} warm boots failed in a row; next try ${new Date(failed.retryAt).toLocaleString()}`
            : `${failed.count} warm boots failed in a row; stopped until the prebuild or its toolboxes change`
          : dormant
            ? "Warm pool asleep: the prebuild has not been spawned for a while; the next spawn refills it"
            : "Sandboxes booted ahead: a spawn of this prebuild takes one instead of booting"
      }
    >
      warm {pool.ready}/{pool.target}
      {pool.booting > 0 ? ` (+${pool.booting} booting)` : ""}
      {dormant ? " · asleep" : ""}
      {failed ? (failed.retryAt ? " · boot failing" : " · boots stopped") : ""}
    </Badge>
  );
}

/**
 * Set a recipe's warm pool (server admins): how many sandboxes stay booted
 * for spawns to claim, and the org they run in (its secrets and
 * auto-included toolboxes; a spawn in another org boots cold).
 */
export function WarmPoolButton({
  prebuildRef,
  pool,
}: {
  prebuildRef: string;
  pool: PrebuildWarmPool | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [size, setSize] = useState(String(pool?.size ?? 0));
  const [orgId, setOrgId] = useState(pool?.orgId ?? "");
  const setWarmPool = useSetWarmPool();
  const { data: orgs } = useQuery({
    ...organizationsListQuery(),
    enabled: open,
  });
  const parsed = Number(size);
  const valid = Number.isInteger(parsed) && parsed >= 0;

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        title="Sandboxes booted ahead for spawns of this prebuild"
        onClick={() => {
          setSize(String(pool?.size ?? 0));
          setOrgId(pool?.orgId ?? "");
          setOpen(true);
        }}
      >
        <Flame />
        Warm pool
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Warm pool</DialogTitle>
            <DialogDescription>
              Keep sandboxes of this prebuild booted, so a spawn takes one in a
              second or two. They count against the server's warm pool maximum
              and empty when the prebuild goes unused.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="warm-pool-size">Warm sandboxes</Label>
              <Input
                id="warm-pool-size"
                type="number"
                min={0}
                step={1}
                value={size}
                onChange={(e) => setSize(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="warm-pool-org">Organization</Label>
              <NativeSelect
                id="warm-pool-org"
                value={orgId}
                onChange={(e) => setOrgId(e.target.value)}
              >
                <option value="">
                  {pool?.orgId ? "Keep the current one" : "The default org"}
                </option>
                {(orgs ?? []).map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </div>
          <DialogFooter>
            <Button
              loading={setWarmPool.isPending}
              disabled={!valid}
              onClick={() =>
                setWarmPool.mutate(
                  {
                    ref: prebuildRef,
                    size: parsed,
                    ...(orgId ? { orgId } : {}),
                  },
                  { onSuccess: () => setOpen(false) },
                )
              }
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
