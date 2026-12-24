import { useState } from "react";
import { Spinner } from "@/components/ui/spinner";

/**
 * A build's own page in a frame of its own origin, with a note until it is
 * there: a page the site's code renders waits for the preview to start, and an
 * empty frame says nothing about that.
 *
 * The caller gives it a `key` naming the build, so another build is another
 * frame and starts with the note again.
 */
export function IsolatedPreviewFrame({
  src,
  title,
  sandbox,
  kind,
}: {
  src: string;
  title: string;
  sandbox: string;
  kind: "release" | "isolated";
}) {
  const [loaded, setLoaded] = useState(false);
  return (
    <div className="relative flex min-h-0 flex-1 bg-stone-50">
      <iframe
        src={src}
        title={title}
        sandbox={sandbox}
        referrerPolicy="no-referrer"
        data-build-preview={kind}
        onLoad={() => setLoaded(true)}
        className="block size-full flex-1 border-0"
      />
      {loaded ? null : (
        <div
          role="status"
          className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-xs text-stone-600"
        >
          <Spinner aria-hidden className="size-4" />
          Starting the preview…
        </div>
      )}
    </div>
  );
}
