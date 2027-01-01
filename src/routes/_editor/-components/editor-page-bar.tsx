import {
  Check,
  Frame,
  Lock,
  type LucideIcon,
  Maximize2,
  Monitor,
  MonitorSmartphone,
  Smartphone,
  Tablet,
  Unlock,
} from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";
import type { StorefrontThemeEditorSearch } from "@/lib/validations/storefront-theme";

import { EditorPathNavigator } from "./editor-path-navigator";

type Device = StorefrontThemeEditorSearch["viewport"];

const DEVICES: readonly Readonly<{
  value: Device;
  label: string;
  icon: LucideIcon;
}>[] = [
  { value: "desktop", label: "Desktop", icon: Monitor },
  { value: "tablet", label: "Tablet", icon: Tablet },
  { value: "mobile", label: "Phone", icon: Smartphone },
];

export type EditorDeviceMenuProps = {
  device: Device;
  sizes: Readonly<Record<Device, Readonly<{ width: number; height: number }>>>;
  /** The width of the page in the canvas now. */
  width: number;
  /** Whether the width is held, so the canvas offers no handles to drag. */
  isWidthLocked: boolean;
  onWidthLockedChange: (locked: boolean) => void;
  onDeviceChange: (device: Device) => void;
  /** The width belongs to a comment group, so nothing changes it in passing. */
  isHeldByComments: boolean;
  /** Where a width of one's own is typed. */
  sizeControl: ReactNode;
  /** How the page scrolls; absent while the preview cannot tell. */
  scrolling?: Readonly<{
    mode: "canvas" | "device";
    canvasHint: string;
    onChange: (mode: "canvas" | "device") => void;
  }>;
};

function DeviceMenuItem({
  icon: Icon,
  label,
  hint,
  active,
  ...props
}: {
  icon: LucideIcon;
  label: string;
  hint?: string;
  active: boolean;
} & Omit<ComponentProps<typeof Button>, "children">) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-pressed={active}
      className="h-8 w-full justify-start gap-2 px-2 text-xs font-normal"
      {...props}
    >
      <Icon className="size-3.5" />
      <span className="font-medium">{label}</span>
      {hint ? (
        <span className="text-muted-foreground tabular-nums">{hint}</span>
      ) : null}
      {active ? <Check className="ml-auto size-3.5" /> : null}
    </Button>
  );
}

/** The size the page is shown at, and how it scrolls. */
export function EditorDeviceMenu({
  device,
  sizes,
  width,
  isWidthLocked,
  onWidthLockedChange,
  onDeviceChange,
  isHeldByComments,
  sizeControl,
  scrolling,
}: EditorDeviceMenuProps) {
  const [open, setOpen] = useState(false);
  const isCustom =
    width !== sizes[device].width || (!isWidthLocked && !isHeldByComments);
  const held = isHeldByComments && isWidthLocked;
  const ActiveIcon = DEVICES.find(({ value }) => value === device)!.icon;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant={open ? "toolbarActive" : "ghost"}
          size="icon"
          className="size-6 shrink-0"
          aria-label={`Preview size: ${isCustom ? "Custom" : DEVICES.find(({ value }) => value === device)!.label}, ${width} pixels`}
          title={`Preview size · ${width} px`}
        >
          <ActiveIcon className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-72 rounded-xl p-1.5"
      >
        <div role="group" aria-label="Preview device">
          {DEVICES.map(({ value, label, icon }) => (
            <DeviceMenuItem
              key={value}
              icon={icon}
              label={label}
              hint={`${sizes[value].width} × ${sizes[value].height}`}
              active={!isCustom && device === value}
              disabled={held}
              aria-label={`${label} preview, ${sizes[value].width} pixels`}
              onClick={() => {
                onDeviceChange(value);
                if (!isHeldByComments) onWidthLockedChange(true);
                setOpen(false);
              }}
            />
          ))}
          <DeviceMenuItem
            icon={Maximize2}
            label="Custom size"
            active={isCustom}
            disabled={held}
            title="Type a width, or drag the edges of the page"
            onClick={() => onWidthLockedChange(false)}
          />
          {isCustom ? (
            <div className="flex items-center pr-2 pb-1 pl-7.5 text-xs">
              {sizeControl}
            </div>
          ) : null}
        </div>
        {isHeldByComments ? (
          <>
            <Separator className="my-1" />
            <DeviceMenuItem
              icon={isWidthLocked ? Lock : Unlock}
              label="Keep this comment group's width"
              active={isWidthLocked}
              onClick={() => onWidthLockedChange(!isWidthLocked)}
            />
          </>
        ) : null}
        {scrolling ? (
          <>
            <Separator className="my-1" />
            <div role="group" aria-label="Preview mode">
              <DeviceMenuItem
                icon={Frame}
                label="Canvas"
                hint="Scrolls the page"
                aria-label="Canvas"
                title={scrolling.canvasHint}
                active={scrolling.mode === "canvas"}
                onClick={() => scrolling.onChange("canvas")}
              />
              <DeviceMenuItem
                icon={MonitorSmartphone}
                label="Device"
                hint="Scrolls in its own frame"
                aria-label="Device"
                title="Device: the page scrolls inside its own frame"
                active={scrolling.mode === "device"}
                onClick={() => scrolling.onChange("device")}
              />
            </div>
          </>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/** What is previewed: the page, and the size it is shown at. */
export function EditorPageBar({
  className,
  deviceMenu,
  ...navigator
}: ComponentProps<typeof EditorPathNavigator> & {
  className?: string;
  deviceMenu: EditorDeviceMenuProps;
}) {
  return (
    <div
      role="group"
      aria-label="Page and preview size"
      className={cn(
        "flex h-8 w-80 max-w-full min-w-0 items-center rounded-lg border bg-popover p-[3px] text-popover-foreground shadow-sm",
        className,
      )}
    >
      <EditorPathNavigator {...navigator} />
      <EditorDeviceMenu {...deviceMenu} />
    </div>
  );
}
