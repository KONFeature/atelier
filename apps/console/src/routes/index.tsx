import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import type { Scope } from "@/api/queries/projects";
import { InboxSection } from "@/components/inbox/inbox-section";
import { LaunchBox } from "@/components/projects/launch-box";
import { ProjectsSection } from "@/components/projects/project-list";

export const Route = createFileRoute("/")({
  component: HomePage,
});

function HomePage() {
  const [scope, setScope] = useState<Scope>("mine");
  return (
    <div className="mx-auto max-w-3xl space-y-8">
      <LaunchBox />
      <InboxSection scope={scope} onScopeChange={setScope} />
      <ProjectsSection scope={scope} />
    </div>
  );
}
