import type { ProjectSummary } from "@atelier/spec";
import { type FormEvent, useId, useState } from "react";
import { useSetProjectBudget } from "@/api/queries/projects";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { parseBudget } from "@/lib/launch-draft";

/** Set a project's budget in dollars, or clear it. */
export function BudgetForm({
  project,
  suggested,
  submitLabel = "Save budget",
  onSaved,
}: {
  project: Pick<ProjectSummary, "id" | "budgetUsd">;
  suggested?: number;
  submitLabel?: string;
  onSaved?: () => unknown;
}) {
  const id = useId();
  const save = useSetProjectBudget(project.id);
  const [text, setText] = useState(
    String(suggested ?? project.budgetUsd ?? ""),
  );
  const budget = parseBudget(text);

  function submit(event: FormEvent) {
    event.preventDefault();
    save.mutate(budget ?? null, { onSuccess: () => onSaved?.() });
  }

  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
      <div className="min-w-0 flex-1 space-y-1 sm:max-w-48">
        <Label htmlFor={id}>Budget in dollars</Label>
        <Input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          placeholder="No limit"
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="h-11 text-[16px] pointer-fine:h-9 pointer-fine:text-sm"
        />
      </div>
      <Button
        type="submit"
        size="touch"
        loading={save.isPending}
        disabled={Number.isNaN(budget)}
      >
        {submitLabel}
      </Button>
    </form>
  );
}
