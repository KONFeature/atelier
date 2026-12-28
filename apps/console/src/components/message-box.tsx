import type { KeyboardEvent, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

/** A text box and its Send button. Cmd/Ctrl+Enter sends; clearing the text
 * once it was sent is up to the caller, who holds it. */
export function MessageBox({
  label,
  placeholder,
  text,
  onTextChange,
  autoFocus,
  pending,
  closed = false,
  sendLabel = "Send",
  onSend,
  onCancel,
  children,
}: {
  label: string;
  placeholder?: string;
  text: string;
  onTextChange: (text: string) => void;
  autoFocus?: boolean;
  pending: boolean;
  /** Nothing can be sent anymore: the text is only there to read. */
  closed?: boolean;
  sendLabel?: string;
  onSend: (text: string) => void;
  onCancel?: () => void;
  /** Shown left of the buttons. */
  children?: ReactNode;
}) {
  function send() {
    if (text.trim() && !pending && !closed) onSend(text.trim());
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      send();
    }
  }

  return (
    <div className="space-y-2">
      <Textarea
        rows={3}
        value={text}
        readOnly={pending || closed}
        aria-label={label}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onChange={(e) => onTextChange(e.target.value)}
        onKeyDown={onKeyDown}
        className="font-sans text-[16px] pointer-fine:text-sm"
      />
      {closed ? null : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {children}
          {onCancel ? (
            <Button
              variant="ghost"
              size="touch"
              disabled={pending}
              onClick={onCancel}
            >
              Cancel
            </Button>
          ) : null}
          <Button
            size="touch"
            loading={pending}
            disabled={!text.trim()}
            onClick={send}
          >
            {sendLabel}
          </Button>
        </div>
      )}
    </div>
  );
}
