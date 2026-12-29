import type { QuestionAnswer, QuestionField } from "@atelier/spec";
import { Check } from "lucide-react";
import { type KeyboardEvent, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

function Choice({
  selected,
  label,
  disabled,
  onClick,
}: {
  selected: boolean;
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant={selected ? "default" : "outline"}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className="h-auto min-h-11 justify-start whitespace-normal text-left pointer-fine:min-h-9"
    >
      {selected ? <Check /> : null}
      {label}
    </Button>
  );
}

function FieldInput({
  id,
  field,
  value,
  locked,
  onChange,
  onKeyDown,
}: {
  id: string;
  field: QuestionField;
  value: QuestionAnswer[string] | undefined;
  locked: boolean;
  onChange: (value: QuestionAnswer[string]) => void;
  onKeyDown: (event: KeyboardEvent) => void;
}) {
  // Typing an option's own words must not empty the line being typed in.
  const [typed, setTyped] = useState(false);
  if (field.type === "text") {
    return (
      <Textarea
        id={id}
        rows={2}
        value={typeof value === "string" ? value : ""}
        readOnly={locked}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        className="font-sans text-[16px] pointer-fine:text-sm"
      />
    );
  }
  const list = Array.isArray(value) ? value : [];
  const text = typeof value === "string" ? value : "";
  const own =
    field.type === "select" &&
    (typed || !field.options?.some((o) => o.value === text));
  const choices = (
    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
      {field.type === "boolean" ? (
        <>
          <Choice
            label="Yes"
            disabled={locked}
            selected={value === true}
            onClick={() => onChange(true)}
          />
          <Choice
            label="No"
            disabled={locked}
            selected={value === false}
            onClick={() => onChange(false)}
          />
        </>
      ) : (
        field.options?.map((option) =>
          field.type === "select" ? (
            <Choice
              key={option.value}
              label={option.label}
              disabled={locked}
              selected={!own && value === option.value}
              onClick={() => {
                setTyped(false);
                // Tapped again, a question that may be skipped is.
                const undo = !field.required && !own && value === option.value;
                onChange(undo ? "" : option.value);
              }}
            />
          ) : (
            <Choice
              key={option.value}
              label={option.label}
              disabled={locked}
              selected={list.includes(option.value)}
              onClick={() =>
                onChange(
                  list.includes(option.value)
                    ? list.filter((v) => v !== option.value)
                    : [...list, option.value],
                )
              }
            />
          ),
        )
      )}
    </div>
  );
  if (field.type !== "select") return choices;
  return (
    <div className="space-y-2">
      {choices}
      <Input
        aria-label="Or write your own answer"
        placeholder="Or write your own answer"
        value={own ? text : ""}
        readOnly={locked}
        onChange={(e) => {
          setTyped(true);
          onChange(e.target.value);
        }}
        onKeyDown={onKeyDown}
        // Marked like a picked option once it holds the answer.
        className={cn(
          "h-11 pointer-fine:h-9",
          own && text && "border-foreground",
        )}
      />
    </div>
  );
}

/** The inputs of one question. Options are buttons, so a phone answers in two
 * taps: pick, send. */
export function QuestionFields({
  fields,
  values,
  asked,
  locked,
  numbered = false,
  onChange,
  onSend,
}: {
  fields: readonly QuestionField[];
  values: QuestionAnswer;
  /** What the row already shows: a label repeating it is only read out. */
  asked: string;
  /** Being sent, or closed: nothing can change. */
  locked: boolean;
  /** The questions of a report: numbered, and none of them is required. */
  numbered?: boolean;
  onChange: (values: QuestionAnswer) => void;
  /** Cmd/Ctrl+Enter in a text field, as in the reply box. */
  onSend: () => void;
}) {
  const id = useId();
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onSend();
    }
  };
  return (
    <div className={numbered ? "space-y-5" : "space-y-3"}>
      {fields.map((field, index) => {
        const optional = !numbered && !field.required && fields.length > 1;
        const number = numbered ? `${index + 1}. ` : "";
        const repeated = field.label.trim() === asked.trim();
        return (
          <fieldset key={field.key} className="min-w-0 space-y-1.5">
            <legend
              className={
                repeated
                  ? "sr-only"
                  : "mb-1.5 text-sm font-medium [overflow-wrap:anywhere]"
              }
            >
              {field.type === "text" ? (
                <label htmlFor={`${id}-${index}`}>
                  {number}
                  {field.label}
                </label>
              ) : (
                `${number}${field.label}`
              )}
              {optional ? (
                <span className="font-normal text-muted-foreground">
                  {" "}
                  (optional)
                </span>
              ) : null}
            </legend>
            {field.type === "multiselect" ? (
              <p className="text-xs text-muted-foreground">
                Pick any that apply
              </p>
            ) : null}
            <FieldInput
              id={`${id}-${index}`}
              field={field}
              value={values[field.key]}
              locked={locked}
              onChange={(value) => onChange({ ...values, [field.key]: value })}
              onKeyDown={onKeyDown}
            />
          </fieldset>
        );
      })}
    </div>
  );
}
