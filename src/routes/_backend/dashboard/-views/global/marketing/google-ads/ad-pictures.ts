/** The shapes Google takes, and the size each is sent in. */
export const AD_SHAPES = {
  landscape: { width: 1200, height: 628, least: [600, 314] },
  square: { width: 1200, height: 1200, least: [300, 300] },
  logo: { width: 512, height: 512, least: [128, 128] },
} as const;
export type AdShape = keyof typeof AD_SHAPES;

/** The middle of a picture, as large as the shape allows. */
export function middleOf(
  picture: { width: number; height: number },
  shape: { width: number; height: number },
) {
  const scale = Math.min(
    picture.width / shape.width,
    picture.height / shape.height,
  );
  const width = shape.width * scale;
  const height = shape.height * scale;
  return {
    x: (picture.width - width) / 2,
    y: (picture.height - height) / 2,
    width,
    height,
  };
}

/** Cuts a picture of the library in the browser; the original is untouched. */
export async function cutPicture(url: string, kind: AdShape): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error("The picture could not be read.");
  const bitmap = await createImageBitmap(await response.blob());
  try {
    const { least, ...shape } = AD_SHAPES[kind];
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser cannot cut pictures.");
    if (kind === "logo") {
      // Whole, since a logo that is cut is not the logo.
      canvas.width = shape.width;
      canvas.height = shape.height;
      const scale = Math.min(
        shape.width / bitmap.width,
        shape.height / bitmap.height,
      );
      const width = bitmap.width * scale;
      const height = bitmap.height * scale;
      context.drawImage(
        bitmap,
        (shape.width - width) / 2,
        (shape.height - height) / 2,
        width,
        height,
      );
      return canvas.toDataURL("image/png").split(",")[1]!;
    }
    const from = middleOf(bitmap, shape);
    if (from.width < least[0] || from.height < least[1]) {
      throw new Error(
        `The picture is too small: Google needs at least ${least[0]} × ${least[1]}.`,
      );
    }
    canvas.width = Math.min(shape.width, Math.round(from.width));
    canvas.height = Math.round((canvas.width * shape.height) / shape.width);
    // A JPEG has no transparency, which would turn black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(
      bitmap,
      from.x,
      from.y,
      from.width,
      from.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    return canvas.toDataURL("image/jpeg", 0.88).split(",")[1]!;
  } finally {
    bitmap.close();
  }
}
