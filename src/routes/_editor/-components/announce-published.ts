import { toast } from "sonner";

const DOMAINS = "/dashboard/settings/domains";

/** A site without a domain is published, and no visitor can open it. */
export function announcePublished(message: string, domain: string | null) {
  if (domain) {
    toast.success(message);
    return;
  }
  toast.warning("Published, but visitors cannot open the site yet", {
    description: "It has no address. Connect a domain to put it online.",
    duration: 15_000,
    action: {
      label: "Connect a domain",
      // Beside the editor, which keeps its place.
      onClick: () => window.open(DOMAINS, "_blank", "noopener"),
    },
  });
}
