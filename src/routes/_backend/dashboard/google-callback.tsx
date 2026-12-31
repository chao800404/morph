import { Card, CardContent } from "@/components/ui/card";
import { finishGoogleConnect } from "@/server/settings/google-insights.serverFn";
import { googleReturn } from "@/lib/google-insights/google-return";
import { googleInsightsQueries } from "@queries/google-insights.queries";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { z } from "zod";

const text = z.coerce.string().max(4096).optional().catch(undefined);

/**
 * Where Google sends the browser after the sign-in (`GOOGLE_CALLBACK_PATH`).
 * A page and not an API route: Morph refuses API requests that come from
 * another site, and this page's own request is same-origin.
 */
export const Route = createFileRoute("/_backend/dashboard/google-callback")({
  validateSearch: z.object({ code: text, state: text, error: text }),
  component: GoogleCallback,
});

function GoogleCallback() {
  const { code, state } = Route.useSearch();
  const navigate = useNavigate();
  const client = useQueryClient();
  const begun = useRef(false);

  useEffect(() => {
    // A code works once.
    if (begun.current) return;
    begun.current = true;
    void (async () => {
      try {
        if (!code || !state) {
          toast.error("Google was not connected.");
        } else {
          const result = await finishGoogleConnect({ data: { code, state } });
          if (result.success) toast.success("Google connected");
          else toast.error(result.message);
        }
      } catch {
        toast.error("Google was not connected. Try again.");
      }
      await client.invalidateQueries({ queryKey: googleInsightsQueries.all() });
      // Replaced, so going back does not send the used code again.
      await navigate({
        to: "/dashboard/$slug",
        params: { slug: googleReturn() },
        replace: true,
      });
    })();
  }, [client, code, navigate, state]);

  return (
    <Card>
      <CardContent className="py-6">
        <p role="status" className="text-muted-foreground text-sm">
          Connecting Google…
        </p>
      </CardContent>
    </Card>
  );
}
