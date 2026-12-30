import { useState, type ReactNode } from "react";

/**
 * The captured picture of what is live, or a drawn stand-in.
 *
 * A release is captured after publishing, but a deployment may have no
 * screenshot credentials and a fresh capture is still queued for a few seconds
 * — so "no image yet" is an ordinary state, not an error.
 */
export const ThemeCaptureImage = ({
  releaseId,
  capturedAt,
  viewport,
  placeholder,
}: {
  releaseId?: string;
  capturedAt?: string;
  viewport: "desktop" | "mobile";
  placeholder: ReactNode;
}) => {
  const [failedCapture, setFailedCapture] = useState<string>();

  if (!releaseId || !capturedAt || failedCapture === capturedAt) {
    return placeholder;
  }

  return (
    <img
      src={`/release-preview/${releaseId}/${viewport}?v=${encodeURIComponent(capturedAt)}`}
      alt=""
      className="absolute inset-0 size-full object-cover object-top"
      onError={() => setFailedCapture(capturedAt)}
    />
  );
};
