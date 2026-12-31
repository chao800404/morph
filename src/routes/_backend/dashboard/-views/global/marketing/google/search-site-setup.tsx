import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { addSiteToSearchConsole } from "@/server/settings/google-insights.serverFn";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";

/** Adds the site to Search Console, with the DNS record Google asks for. */
export function SearchSiteSetup({
  allowed,
  asking,
  onAllow,
  onDone,
}: {
  allowed: boolean;
  asking: boolean;
  onAllow: () => void;
  onDone: () => void;
}) {
  const add = useMutation({
    mutationFn: () => addSiteToSearchConsole(),
    onSuccess: (result) => {
      if (!result.success) toast.error(result.message);
      else if (result.data.state === "done") {
        toast.success(`${result.data.site} is in Search Console`);
        onDone();
      }
    },
    onError: () => toast.error("Could not add the site. Try again later."),
  });
  const left =
    add.data?.success && add.data.data.state !== "done" ? add.data.data : null;
  if (!allowed) {
    return (
      <div className="space-y-2 text-sm">
        <Button variant="outline" disabled={asking} onClick={onAllow}>
          Allow adding the site to Search Console
        </Button>
        <p className="text-muted-foreground">
          Google asks once more, and Morph then does the rest.
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-3 text-sm">
      {left?.state === "waiting" ? (
        <p role="status">
          The DNS record is added. Google has not seen it yet: try again in a
          few minutes.
        </p>
      ) : null}
      {left?.state === "record" ? (
        <div role="status" className="space-y-2">
          <p>
            Morph does not manage this domain&apos;s DNS. Add this{" "}
            <strong>TXT</strong> record where it is managed, keep the other
            records, then try again.
          </p>
          <Input readOnly aria-label="Record name" value={left.name} />
          <Input
            readOnly
            aria-label="Record content"
            value={left.content}
            onFocus={(event) => event.target.select()}
          />
        </div>
      ) : null}
      <Button
        variant="outline"
        disabled={add.isPending}
        onClick={() => add.mutate()}
      >
        {add.isPending
          ? "Adding…"
          : left
            ? "Try again"
            : "Add the site to Search Console"}
      </Button>
    </div>
  );
}
