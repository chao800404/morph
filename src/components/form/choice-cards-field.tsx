import { fieldControlVariants } from "@/components/ui/field-control";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import type {
  ChoiceCardIcon,
  ChoiceCardsFormField,
} from "@/lib/validations/form";
import type { IconType } from "react-icons";
import { SiAstro, SiTanstack } from "react-icons/si";

const ICONS: Record<ChoiceCardIcon, IconType> = {
  astro: SiAstro,
  "tanstack-start": SiTanstack,
};

export const ChoiceCardsField = ({
  field,
  value,
  onChange,
}: {
  field: ChoiceCardsFormField;
  value: string;
  onChange?: (value: string) => void;
}) => {
  const tiles = field.options.every((option) => option.icon);
  const labelId = `field-${field.name}-label`;
  return (
    <div className="space-y-3">
      {field.label ? (
        <Label id={labelId} className="text-sm font-medium">
          {field.label}
          {field.optional ? (
            <span className="font-normal text-muted-foreground">
              {" "}
              (Optional)
            </span>
          ) : null}
        </Label>
      ) : null}
      <div
        className={tiles ? "grid gap-3 sm:grid-cols-2" : "space-y-3"}
        role="radiogroup"
        aria-labelledby={field.label ? labelId : undefined}
        aria-label={field.label ? undefined : field.name}
      >
        {field.options.map((option) => {
          const selected = option.value === value;
          const Icon = option.icon && ICONS[option.icon];
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={field.disabled}
              onClick={() => onChange?.(option.value)}
              className={cn(
                fieldControlVariants({ variant: "card" }),
                "w-full p-4 text-left transition-[color,background-color,border-color,box-shadow,transform] active:scale-[0.995]",
                // A button centres its content; side by side the titles must line up.
                tiles && "flex flex-col justify-start",
                selected &&
                  "border-primary/50 bg-primary/5 ring-[1.5px] ring-inset ring-primary/50 shadow-sm hover:bg-primary/10",
              )}
            >
              <span className="flex items-start gap-3">
                {Icon ? (
                  <Icon
                    aria-hidden
                    className={cn(
                      "size-6 shrink-0",
                      selected ? "text-foreground" : "text-muted-foreground",
                    )}
                  />
                ) : (
                  <span
                    className={cn(
                      "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border shadow-xs",
                      selected
                        ? "border-primary bg-primary"
                        : "border-muted-foreground/50 bg-background",
                    )}
                  >
                    {selected ? (
                      <span className="size-1.5 rounded-full bg-primary-foreground" />
                    ) : null}
                  </span>
                )}
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-foreground">
                    {option.label}
                  </span>
                  {option.description ? (
                    <span className="mt-1 block text-sm text-muted-foreground">
                      {option.description}
                    </span>
                  ) : null}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
