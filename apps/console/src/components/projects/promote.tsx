import { Network } from "lucide-react";
import { useState } from "react";
import { usePromoteProject } from "@/api/queries/projects";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function Promote({ projectId }: { projectId: string }) {
  const promote = usePromoteProject(projectId);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="outline"
        size="touch"
        onClick={() => {
          promote.reset();
          setOpen(true);
        }}
      >
        <Network />
        Give it a coordinator
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Give it a coordinator?</DialogTitle>
            <DialogDescription>
              It plans the next steps, runs several sessions and asks you to
              approve a brief before building. You can't go back to a single
              session.
            </DialogDescription>
          </DialogHeader>
          {promote.error ? (
            <p
              role="alert"
              className="text-sm text-danger [overflow-wrap:anywhere]"
            >
              {promote.error.message}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              variant="outline"
              size="touch"
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button
              size="touch"
              loading={promote.isPending}
              onClick={() =>
                promote.mutate(undefined, { onSuccess: () => setOpen(false) })
              }
            >
              Add coordinator
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
