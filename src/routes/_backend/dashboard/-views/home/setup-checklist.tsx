import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { SetupTaskId, SiteSource } from "@/lib/store-setup/store-setup";
import { leaveStoreSetup } from "@/server/store-setup/store-setup.serverFn";
import { storeSetupQueries } from "@queries/store-setup.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight, CheckCircle2, CircleDashed, X } from "lucide-react";
import { toast } from "sonner";

type Target = { title: string; settings?: true; slug: string };

const TASKS: Record<SetupTaskId, Target> = {
  publish: { title: "Edit and publish your site", slug: "online-store" },
  domain: { title: "Connect a domain", settings: true, slug: "domains" },
  "api-key": {
    title: "Create an API key",
    settings: true,
    slug: "secret-api-keys",
  },
  region: {
    title: "Choose where you sell",
    settings: true,
    slug: "regions",
  },
  product: { title: "Add a product", slug: "products" },
  location: {
    title: "Add the place you ship from",
    settings: true,
    slug: "locations",
  },
  shipping: {
    title: "Set shipping options and prices",
    settings: true,
    slug: "locations",
  },
  tax: { title: "Set your taxes", settings: true, slug: "tax-regions" },
  order: { title: "Place a test order", slug: "orders" },
  staff: { title: "Invite your team", settings: true, slug: "users" },
  google: { title: "Connect Google", slug: "google" },
};

const titleOf = (id: SetupTaskId, source: SiteSource | null) =>
  id === "publish" && source === "import"
    ? "Import and publish your code"
    : TASKS[id].title;

/** What is left before the site is open. Gone once it is dismissed. */
export function SetupChecklist() {
  const { data } = useQuery(storeSetupQueries.current());
  const setup = data?.success ? data.data : null;
  if (setup?.stage !== "checklist") return null;
  return <Checklist source={setup.siteSource} />;
}

function Checklist({ source }: { source: SiteSource | null }) {
  const queryClient = useQueryClient();
  // Staff who are not administrators are refused, and see no list.
  const { data } = useQuery({ ...storeSetupQueries.tasks(), retry: false });
  const dismiss = useMutation({
    mutationFn: () => leaveStoreSetup({ data: { stage: "checklist" } }),
    onSuccess: async (result) => {
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      await queryClient.invalidateQueries({
        queryKey: storeSetupQueries.current().queryKey,
      });
    },
    onError: () => toast.error("The list could not be closed. Try again."),
  });
  if (!data?.success) return null;
  const tasks = data.data;
  const done = tasks.filter((task) => task.done).length;

  return (
    <Card role="region" aria-label="Finish setting up" className="w-full">
      <CardHeader>
        <CardTitle>Finish setting up</CardTitle>
        <CardDescription>
          {done} of {tasks.length} done
        </CardDescription>
        <CardAction>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close this list"
            title="Close this list"
            disabled={dismiss.isPending}
            onClick={() => dismiss.mutate()}
          >
            <X className="size-4" />
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <ul className="flex flex-col">
          {tasks.map((task) => {
            const target = TASKS[task.id];
            const row = (
              <>
                {task.done ? (
                  <CheckCircle2
                    aria-label="Done"
                    className="size-4 shrink-0 text-emerald-500 dark:text-emerald-400"
                  />
                ) : (
                  <CircleDashed
                    aria-label="To do"
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                )}
                <span
                  className={task.done ? "text-muted-foreground" : undefined}
                >
                  {titleOf(task.id, source)}
                </span>
                <ArrowRight
                  aria-hidden="true"
                  className="ml-auto size-4 text-muted-foreground"
                />
              </>
            );
            const className =
              "flex items-center gap-3 rounded-md px-2 py-2 text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring";
            return (
              <li key={task.id}>
                {target.settings ? (
                  <Link
                    to="/dashboard/settings/$slug"
                    params={{ slug: target.slug }}
                    className={className}
                  >
                    {row}
                  </Link>
                ) : (
                  <Link
                    to="/dashboard/$slug"
                    params={{ slug: target.slug }}
                    className={className}
                  >
                    {row}
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
