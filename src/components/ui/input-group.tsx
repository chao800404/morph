"use client";

import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

import { Button } from "@/components/ui/button";
import { fieldControlVariants } from "@/components/ui/field-control";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/**
 * A field control with static segments attached to it — a `/` before a handle,
 * a currency code, a reveal button.
 *
 * The wrapper is the control surface and the inner input is transparent, so an
 * addon sits inside the same box rather than beside a second one. Which is why
 * the surface tokens come from `fieldControlVariants`: an InputGroup and a bare
 * `Input` stand next to each other in the same form, and a group that owned its
 * own border and background would drift the moment `Input` changed.
 */
const InputGroupVariants = cva(
  cn(
    "group/input-group relative flex w-full items-center overflow-hidden outline-none",
    "min-w-0 has-[>textarea]:h-auto",
    "has-[[data-slot][aria-invalid=true]]:border-destructive has-[[data-slot][aria-invalid=true]]:ring-destructive/20 dark:has-[[data-slot][aria-invalid=true]]:ring-destructive/40",
    // Variants based on alignment.
    "has-[>[data-align=inline-start]]:[&>input]:pl-2",
    "has-[>[data-align=inline-end]]:[&>input]:pr-2",
    "has-[>[data-align=block-start]]:h-auto has-[>[data-align=block-start]]:flex-col has-[>[data-align=block-start]]:[&>input]:pb-3",
    "has-[>[data-align=block-end]]:h-auto has-[>[data-align=block-end]]:flex-col has-[>[data-align=block-end]]:[&>input]:pt-3",
  ),
  {
    variants: {
      variant: {
        default: fieldControlVariants({ variant: "default" }),
        card: fieldControlVariants({ variant: "card" }),
        // The Card header surface, matching `Button`'s variant of the same
        // name. It is a toolbar chrome colour, not a field colour, so it does
        // not come from the field tokens.
        cardHeader: cn(
          "rounded-md border shadow-xs transition-[color,box-shadow]",
          "bg-zinc-100 placeholder:text-zinc-400 border-zinc-200 text-zinc-500 inset-shadow-xs inset-shadow-white",
          "dark:bg-zinc-700/30 dark:placeholder:text-zinc-500 dark:text-zinc-500/80 dark:shadow-sm dark:inset-shadow-none dark:border-l-0 dark:border-zinc-500/30 dark:border-r-0 dark:border-b-0 dark:shadow-zinc-900 dark:inset-ring dark:inset-ring-zinc-600/20",
          "hover:bg-zinc-300/40 hover:text-zinc-300 hover:dark:bg-zinc-700/40",
        ),
      },
      size: {
        xs: "h-7 rounded-md-plus",
        sm: "h-8",
        md: "h-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "md",
    },
  },
);

function InputGroup({
  className,
  showFocus = true,
  variant = "default",
  size = "md",
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof InputGroupVariants> & { showFocus?: boolean }) {
  return (
    <div
      data-slot="input-group"
      role="group"
      className={cn(
        InputGroupVariants({ variant, size }),
        // The wrapper is what the author sees as the control, so the focus ring
        // is drawn on it rather than on the inner input.
        showFocus &&
          "has-[[data-slot=input-group-control]:focus-visible]:outline-solid has-[[data-slot=input-group-control]:focus-visible]:outline-1 has-[[data-slot=input-group-control]:focus-visible]:-outline-offset-1 has-[[data-slot=input-group-control]:focus-visible]:outline-ring has-[[data-slot=input-group-control]:focus-visible]:ring-ring-halo has-[[data-slot=input-group-control]:focus-visible]:ring-[3px]",
        className,
      )}
      {...props}
    />
  );
}

const inputGroupAddonVariants = cva(
  "text-muted-foreground flex h-auto cursor-text items-center justify-center gap-2 py-1.5 text-sm font-medium select-none [&>svg:not([class*='size-'])]:size-4 [&>kbd]:rounded-[calc(var(--radius)-5px)] group-data-[disabled=true]/input-group:opacity-50",
  {
    variants: {
      align: {
        "inline-start":
          "order-first pl-3 has-[>button]:ml-[-0.45rem] has-[>kbd]:ml-[-0.35rem]",
        "inline-end":
          "order-last pr-3 has-[>button]:mr-[-0.45rem] has-[>kbd]:mr-[-0.35rem]",
        "block-start":
          "order-first w-full justify-start px-3 pt-3 [.border-b]:pb-3 group-has-[>input]/input-group:pt-2.5",
        "block-end":
          "order-last w-full justify-start px-3 pb-3 [.border-t]:pt-3 group-has-[>input]/input-group:pb-2.5",
      },
      /**
       * Rules the addon off from the typing area.
       *
       * Static affixes need it — without a divider a leading `/` reads as the
       * first character of the value. Icons and buttons do not, so it is opt-in.
       */
      separated: {
        true: "self-stretch border-border",
        false: "",
      },
    },
    compoundVariants: [
      { align: "inline-start", separated: true, className: "border-r pr-3" },
      { align: "inline-end", separated: true, className: "border-l pl-3" },
    ],
    defaultVariants: {
      align: "inline-start",
      separated: false,
    },
  },
);

function InputGroupAddon({
  className,
  align = "inline-start",
  separated = false,
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof inputGroupAddonVariants>) {
  return (
    <div
      role="group"
      data-slot="input-group-addon"
      data-align={align}
      className={cn(inputGroupAddonVariants({ align, separated }), className)}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button")) {
          return;
        }
        e.currentTarget.parentElement?.querySelector("input")?.focus();
      }}
      {...props}
    />
  );
}

const inputGroupButtonVariants = cva(
  "text-sm shadow-none flex gap-2 items-center",
  {
    variants: {
      size: {
        xs: "h-6 gap-1 px-2 rounded-[calc(var(--radius)-5px)] [&>svg:not([class*='size-'])]:size-3.5 has-[>svg]:px-2",
        sm: "h-8 px-2.5 gap-1.5 rounded-md has-[>svg]:px-2.5",
        "icon-xs": "size-6 rounded-[calc(var(--radius)-5px)] p-0 has-[>svg]:p-0",
        "icon-sm": "size-8 p-0 has-[>svg]:p-0",
      },
    },
    defaultVariants: {
      size: "xs",
    },
  },
);

function InputGroupButton({
  className,
  type = "button",
  variant = "ghost",
  size = "xs",
  ...props
}: Omit<React.ComponentProps<typeof Button>, "size"> &
  VariantProps<typeof inputGroupButtonVariants>) {
  return (
    <Button
      type={type}
      data-size={size}
      variant={variant}
      className={cn(inputGroupButtonVariants({ size }), className)}
      {...props}
    />
  );
}

function InputGroupText({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "text-muted-foreground flex items-center gap-2 text-sm [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    />
  );
}

/**
 * The control inside a group. It contributes no surface of its own — border,
 * background and ring all belong to the wrapper, so the addons share one box.
 */
function InputGroupInput({
  className,
  ...props
}: React.ComponentProps<typeof Input>) {
  return (
    <Input
      data-slot="input-group-control"
      className={cn(
        "flex-1 rounded-none border-0 bg-transparent shadow-none focus-visible:outline-none focus-visible:ring-0 focus-visible:border-0 dark:bg-transparent",
        className,
      )}
      {...props}
    />
  );
}

function InputGroupTextarea({
  className,
  ...props
}: React.ComponentProps<"textarea">) {
  return (
    <Textarea
      data-slot="input-group-control"
      className={cn(
        "flex-1 resize-none rounded-none border-0 bg-transparent py-3 shadow-none focus-visible:outline-none focus-visible:ring-0 dark:bg-transparent",
        className,
      )}
      {...props}
    />
  );
}

export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
  InputGroupTextarea,
};
