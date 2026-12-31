import { AssetLibraryPicker } from "@/components/asset/asset-library-picker";
import type { SelectedAsset } from "@/components/asset/asset-tile";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ImagePlus, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { cutPicture, type AdShape } from "./ad-pictures";

export type CutPicture = {
  id: string;
  name: string;
  cuts: Partial<Record<AdShape, string>>;
};

/** Pictures of the media library, cut to the shapes an ad needs. */
export function AdPictureField({
  label,
  shapes,
  most,
  value,
  onChange,
}: {
  label: string;
  shapes: readonly AdShape[];
  most: number;
  value: readonly CutPicture[];
  onChange: (next: CutPicture[]) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const [cutting, setCutting] = useState(false);
  const toggle = async (asset: SelectedAsset) => {
    if (value.some(({ id }) => id === asset.id)) {
      onChange(value.filter(({ id }) => id !== asset.id));
      return;
    }
    setCutting(true);
    try {
      const cuts = Object.fromEntries(
        await Promise.all(
          shapes.map(async (shape) => [
            shape,
            await cutPicture(asset.url, shape),
          ]),
        ),
      ) as CutPicture["cuts"];
      onChange([...value, { id: asset.id, name: asset.name, cuts }]);
      if (value.length + 1 >= most) setChoosing(false);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not use the picture.",
      );
    } finally {
      setCutting(false);
    }
  };
  return (
    <div className="space-y-2" role="group" aria-label={label}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{label}</span>
        <Button
          type="button"
          size="icon"
          variant="outline"
          aria-label={`Choose: ${label}`}
          title="Choose from the media library"
          disabled={value.length >= most}
          onClick={() => setChoosing(true)}
        >
          <ImagePlus className="size-4" />
        </Button>
      </div>
      {value.length ? (
        <ul className="flex flex-wrap gap-3">
          {value.map((picture) => (
            <li key={picture.id} className="flex items-start gap-1">
              {shapes.map((shape) => (
                <img
                  key={shape}
                  alt={picture.name}
                  className="bg-muted h-16 rounded border"
                  src={`data:image/${shape === "logo" ? "png" : "jpeg"};base64,${picture.cuts[shape]}`}
                />
              ))}
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={`Remove ${picture.name}`}
                title="Remove"
                onClick={() =>
                  onChange(value.filter(({ id }) => id !== picture.id))
                }
              >
                <X className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <Dialog open={choosing} onOpenChange={setChoosing}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{label}</DialogTitle>
            <DialogDescription>
              {shapes.includes("logo")
                ? "Shown whole, in a square."
                : "The middle is used, once wide and once square."}
            </DialogDescription>
          </DialogHeader>
          <AssetLibraryPicker
            assetType="image"
            selectedIds={value.map(({ id }) => id)}
            atLimit={value.length >= most}
            disabled={cutting}
            onToggle={(asset) => void toggle(asset)}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
