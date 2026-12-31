import { useTaskInbox } from "@/hooks/use-task-inbox";
import { useTaskNotifications } from "@/hooks/use-task-notifications";

/** Mounted once for a signed-in user: finished tasks notify while the tab is
 * hidden. Renders nothing. */
export function TaskInboxEffects() {
  const { tasks } = useTaskInbox();
  useTaskNotifications(tasks);
  return null;
}
