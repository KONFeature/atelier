/** Who may see a project or an inbox item. */
import { SANDBOX_ORG_ANNOTATION } from "@atelier/spec";
import type { ControlContainer } from "../control/index.ts";
import { OWNER_ID_METADATA } from "../shared/lib/git-attribution.ts";

/** The sandbox access rule, on labels built from the row itself. */
export function canAccessRow(
  control: Pick<ControlContainer, "canAccessSandbox">,
  userId: string,
  row: { ownerId: string; orgId: string },
): boolean {
  return control.canAccessSandbox(userId, {
    metadata: { [OWNER_ID_METADATA]: row.ownerId },
    annotations: row.orgId ? { [SANDBOX_ORG_ANNOTATION]: row.orgId } : {},
  });
}
