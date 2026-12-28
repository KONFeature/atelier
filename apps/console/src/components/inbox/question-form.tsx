import type { QuestionAnswer, QuestionField } from "@atelier/spec";
import { Check } from "lucide-react";
import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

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
}: {
  id: string;
  field: QuestionField;
  value: QuestionAnswer[string] | undefined;
  locked: boolean;
  onChange: (value: QuestionAnswer[string]) => void;
}) {
  if (field.type === "text") {
    return (
      <Textarea
        id={id}
        rows={2}
        value={typeof value === "string" ? value : ""}
        readOnly={locked}
        onChange={(e) => onChange(e.target.value)}
        className="font-sans text-[16px] pointer-fine:text-sm"
      />
    );
  }
  const list = Array.isArray(value) ? value : [];
  return (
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
              selected={value === option.value}
              onClick={() => onChange(option.value)}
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
}

/** The inputs of one question. Options are buttons, so a phone answers in two
 * taps: pick, send. */
export function QuestionFields({
  fields,
  values,
  asked,
  locked,
  onChange,
}: {
  fields: readonly QuestionField[];
  values: QuestionAnswer;
  /** What the row already shows: a label repeating it is only read out. */
  asked: string;
  /** Being sent, or closed: nothing can change. */
  locked: boolean;
  onChange: (values: QuestionAnswer) => void;
}) {
  const id = useId();
  return (
    <div className="space-y-3">
      {fields.map((field, index) => {
        const optional = !field.required && fields.length > 1;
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
                <label htmlFor={`${id}-${index}`}>{field.label}</label>
              ) : (
                field.label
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
            />
          </fieldset>
        );
      })}
    </div>
  );
}
