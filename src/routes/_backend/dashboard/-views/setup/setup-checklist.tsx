import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import type {
  SetupTask,
  SetupTaskId,
  SiteSource,
} from "@/lib/store-setup/store-setup";
import { cn } from "@/lib/utils";
import {
  leaveStoreSetup,
  skipSetupTask,
} from "@/server/store-setup/store-setup.serverFn";
import { storeSetupQueries } from "@queries/store-setup.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, CircleDashed, ListChecks, X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

type Target = {
  title: string;
  settings?: true;
  slug: string;
  /** The page has a form to start with, opened until the task is done. */
  create?: true;
};

const TASKS: Record<SetupTaskId, Target> = {
  publish: { title: "Edit and publish your site", slug: "online-store" },
  domain: {
    title: "Connect a domain",
    settings: true,
    slug: "domains",
    create: true,
  },
  "api-key": {
    title: "Create an API key",
    settings: true,
    slug: "secret-api-keys",
    create: true,
  },
  region: {
    title: "Choose where you sell",
    settings: true,
    slug: "regions",
    create: true,
  },
  product: { title: "Add a product", slug: "products", create: true },
  location: {
    title: "Add the place you ship from",
    settings: true,
    slug: "locations",
    create: true,
  },
  // Set on a place that exists: its list is where to pick it.
  shipping: {
    title: "Set shipping options and prices",
    settings: true,
    slug: "locations",
  },
  tax: {
    title: "Set your taxes",
    settings: true,
    slug: "tax-regions",
    create: true,
  },
  order: { title: "Place a test order", slug: "orders", create: true },
  staff: {
    title: "Invite your team",
    settings: true,
    slug: "users",
    create: true,
  },
  google: { title: "Connect Google", slug: "google" },
};

const titleOf = (id: SetupTaskId, source: SiteSource | null) =>
  id === "publish" && source === "import"
    ? "Import and publish your code"
    : TASKS[id].title;

const OPEN_KEY = "morph:setup-list";
const readOpen = () => {
  try {
    return window.localStorage.getItem(OPEN_KEY);
  } catch {
    return null;
  }
};
const saveOpen = (open: boolean) => {
  try {
    window.localStorage.setItem(OPEN_KEY, open ? "open" : "small");
  } catch {
    // Only remembered until the page is loaded again.
  }
};
const isNarrow = () => window.innerWidth < 1024;

/**
 * What is left before the site is open, beside every page of the dashboard.
 * Below the full-screen forms, whose buttons are in the same corner.
 */
export function SetupChecklist({
  source,
  pathname,
}: {
  source: SiteSource | null;
  pathname: string;
}) {
  const queryClient = useQueryClient();
  // Null until the browser says how it was left.
  const [open, setOpen] = useState<boolean | null>(null);
  const [never, setNever] = useState(false);
  useEffect(() => {
    const saved = readOpen();
    setOpen(!isNarrow() && saved !== "small");
  }, []);
  // Tasks are done on other pages: leaving one shows it.
  useEffect(() => {
    void queryClient.invalidateQueries({
      queryKey: storeSetupQueries.tasks().queryKey,
    });
  }, [pathname, queryClient]);
  const { data } = useQuery({ ...storeSetupQueries.tasks(), retry: false });
  const dismiss = useMutation({
    mutationFn: () => leaveStoreSetup({ data: { stage: "checklist" } }),
    onSuccess: async (result) => {
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      toast.success("You can show the list again in Settings > Store");
      await queryClient.invalidateQueries({
        queryKey: storeSetupQueries.current().queryKey,
      });
    },
    onError: () => toast.error("The list could not be closed. Try again."),
  });
  const skip = async (id: SetupTaskId, skipped: boolean): Promise<void> => {
    const result = await skipSetupTask({ data: { id, skipped } }).catch(
      () => null,
    );
    if (!result?.success) {
      toast.error(result?.message ?? "The list could not be saved. Try again.");
      return;
    }
    await queryClient.invalidateQueries({
      queryKey: storeSetupQueries.tasks().queryKey,
    });
    if (skipped) {
      toast.success(result.message, {
        action: { label: "Undo", onClick: () => void skip(id, false) },
      });
    }
  };
  const show = (next: boolean) => {
    setOpen(next);
    saveOpen(next);
  };
  // Nothing is left to say once every task was removed.
  if (open === null || !data?.success || data.data.length === 0) return null;
  const tasks = [
    ...data.data.filter((task) => !task.done),
    ...data.data.filter((task) => task.done),
  ];
  const progress = `${tasks.filter((task) => task.done).length} of ${tasks.length} done`;

  if (!open) {
    return (
      <Button
        type="button"
        variant="outline"
        className="fixed right-4 bottom-4 z-40 gap-2 bg-popover shadow-lg"
        aria-label={`Finish setting up, ${progress}`}
        onClick={() => show(true)}
      >
        <ListChecks className="size-4" />
        Setup
        <span className="text-muted-foreground">{progress}</span>
      </Button>
    );
  }
  return (
    <section
      aria-label="Finish setting up"
      className="fixed right-4 bottom-4 z-40 flex max-h-[min(28rem,70svh)] w-80 max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-lg"
    >
      <header className="flex items-center gap-2 border-b py-2 pr-2 pl-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-medium">Finish setting up</h2>
          <p className="text-xs text-muted-foreground">{progress}</p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={never ? "Close for good" : "Make small"}
          title={never ? "Close for good" : "Make small"}
          disabled={dismiss.isPending}
          onClick={() => (never ? dismiss.mutate() : show(false))}
        >
          <X className="size-4" />
        </Button>
      </header>
      <ul className="min-h-0 flex-1 divide-y overflow-y-auto">
        {tasks.map((task) => {
          const title = titleOf(task.id, source);
          return (
            <li
              key={task.id}
              className="flex items-center pr-2 hover:bg-accent/50"
            >
              <TaskLink
                task={task}
                title={title}
                onOpen={() => {
                  if (isNarrow()) setOpen(false);
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove from the list: ${title}`}
                title="Remove from the list"
                onClick={() => void skip(task.id, true)}
              >
                <X className="size-4 text-muted-foreground" />
              </Button>
            </li>
          );
        })}
      </ul>
      <label className="flex items-center gap-2 border-t px-4 py-2.5 text-xs text-muted-foreground">
        <Checkbox
          checked={never}
          onCheckedChange={(value) => setNever(value === true)}
        />
        Don&apos;t show this again
      </label>
    </section>
  );
}

/** Straight to where the task is done; once it is, to what was made. */
function TaskLink({
  task,
  title,
  onOpen,
}: {
  task: SetupTask;
  title: string;
  onOpen: () => void;
}) {
  const { slug, settings, create } = TASKS[task.id];
  const creates = create && !task.done;
  const Icon = task.done ? CheckCircle2 : CircleDashed;
  return (
    <Link
      to={
        settings
          ? creates
            ? "/dashboard/settings/$slug/create"
            : "/dashboard/settings/$slug"
          : creates
            ? "/dashboard/$slug/create"
            : "/dashboard/$slug"
      }
      params={{ slug }}
      onClick={onOpen}
      className="flex min-w-0 flex-1 items-center gap-3 py-2.5 pl-4 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <Icon
        aria-label={task.done ? "Done" : "To do"}
        className={cn(
          "size-4 shrink-0",
          task.done
            ? "text-emerald-500 dark:text-emerald-400"
            : "text-muted-foreground",
        )}
      />
      <span className={cn("min-w-0", task.done && "text-muted-foreground")}>
        {title}
      </span>
    </Link>
  );
}
