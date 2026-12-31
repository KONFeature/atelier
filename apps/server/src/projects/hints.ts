/** "Something changed, refetch": what the SSE feed is made of. Owner and org
 * travel along so the feed can apply the access rule. */
import { createChildLogger } from "../shared/lib/logger.ts";

const log = createChildLogger("project-hints");

export interface Hint {
  resource: "inbox" | "projects";
  id: string;
  ownerId: string;
  orgId: string;
}

export class Hints {
  private readonly listeners = new Set<(hint: Hint) => void>();

  emit(
    resource: Hint["resource"],
    row: { id: string; ownerId: string; orgId: string },
  ): void {
    const { id, ownerId, orgId } = row;
    for (const listener of this.listeners) {
      try {
        listener({ resource, id, ownerId, orgId });
      } catch (err) {
        log.warn({ err }, "Hint listener failed");
      }
    }
  }

  /** Returns the unsubscribe function. */
  on(listener: (hint: Hint) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
