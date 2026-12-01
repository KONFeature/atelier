import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * A command or snippet with a copy button in its corner. Multi-line
 * snippets keep their layout and scroll; one-liners wrap.
 */
export function CopyableCode({
  value,
  label,
  onCopied,
  className,
}: {
  value: string;
  /** What is copied, for the button's accessible name ("Copy setup script"). */
  label: string;
  onCopied?: () => void;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const multiline = value.includes("\n");
  return (
    <div className={cn("relative", className)}>
      <pre
        className={cn(
          "rounded-md border bg-muted/50 py-2 pr-10 pl-3 font-mono text-xs leading-relaxed",
          multiline
            ? "max-h-72 overflow-auto whitespace-pre"
            : "whitespace-pre-wrap break-all",
        )}
      >
        {value}
      </pre>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="absolute top-1 right-1 size-7"
        aria-label={`Copy ${label}`}
        onClick={() => {
          navigator.clipboard
            .writeText(value)
            .then(() => {
              setCopied(true);
              onCopied?.();
            })
            .catch(() => toast.error("Failed to copy to clipboard"));
        }}
      >
        {copied ? <Check className="text-success" /> : <Copy />}
      </Button>
    </div>
  );
}
