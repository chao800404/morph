import { ThemeCaptureImage } from "@/routes/_backend/dashboard/-components/theme-capture-image";
import { storefrontQueries } from "@queries/storefront.queries";
import { useQuery } from "@tanstack/react-query";

const EmptyStorefrontPreview = () => (
  <div className="grid flex-1 grid-rows-[1.05fr_1fr] gap-2 bg-card p-2">
    <div className="rounded-md bg-accent/80" />
    <div className="grid grid-cols-4 gap-2">
      {Array.from({ length: 4 }, (_, index) => (
        <div key={index} className="rounded-md bg-accent/80" />
      ))}
    </div>
  </div>
);

/** The live site's home page, from the capture Online Store already shows. */
export const StorefrontHomePreview = () => {
  const { data } = useQuery(storefrontQueries.detail());
  const storefront = data?.success ? data.data : null;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ThemeCaptureImage
        releaseId={storefront?.activeReleaseId ?? undefined}
        capturedAt={storefront?.activeReleaseCapturedAt ?? undefined}
        viewport="desktop"
        placeholder={<EmptyStorefrontPreview />}
      />
    </div>
  );
};
