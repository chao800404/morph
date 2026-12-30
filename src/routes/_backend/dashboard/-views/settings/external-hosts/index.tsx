import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { changeExternalHost } from "@/server/settings/external-hosts.serverFn";
import { externalHostQueries } from "@queries/external-host.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, KeyRound, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

type Change = {
  host: string;
  action: "allow" | "remove" | "secrets";
  secretNames?: string[];
  expectedVersion: number | null;
};
type Host = {
  origin: string;
  status: string;
  version: number;
  secretNames: readonly string[];
};

const nameOf = (origin: string) => origin.replace("https://", "");

/** Settings > External hosts: what a site asked for, and what it may reach. */
export default function ExternalHostsView() {
  const client = useQueryClient();
  const query = useQuery(externalHostQueries.list());
  const [typed, setTyped] = useState("");
  const change = useMutation({
    mutationFn: (data: Change) => changeExternalHost({ data }),
    onSuccess: (result, sent) => {
      if (!result.success) toast.error(result.message);
      else if (sent.expectedVersion === null) setTyped("");
      return client.invalidateQueries({ queryKey: externalHostQueries.all() });
    },
    onError: () => toast.error("Could not save the host. Try again later."),
  });

  const result = query.data;
  const hosts: Host[] = result?.success ? result.data.hosts : [];
  const secretNames: string[] = result?.success ? result.data.secretNames : [];
  const asked = hosts.filter((host) => host.status === "asked");
  const allowed = hosts.filter((host) => host.status === "approved");
  const problem = query.isError
    ? "Could not read the hosts. Try again later."
    : result && !result.success
      ? result.message
      : null;

  return (
    <div className="space-y-4">
      {asked.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Waiting for you</CardTitle>
            <CardDescription>
              Your site tried to reach these hosts from a preview and was
              refused.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <HostList
              hosts={asked}
              action="allow"
              disabled={change.isPending}
              onChange={change.mutate}
            />
          </CardContent>
        </Card>
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle>Allowed hosts</CardTitle>
          <CardDescription>
            Your site&apos;s code can read from these hosts, and send data to
            them, in Live Preview, Build Preview and when pages are built. Allow
            only hosts you trust. A secret you send to a host is added by Morph
            on the way; your code sees a placeholder, but the host could reveal
            it.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 pt-6">
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (typed.trim())
                change.mutate({
                  host: typed,
                  action: "allow",
                  expectedVersion: null,
                });
            }}
          >
            <Input
              aria-label="Host"
              placeholder="api.example.com"
              autoCapitalize="none"
              spellCheck={false}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
            <Button
              type="submit"
              size="icon"
              variant="outline"
              aria-label="Allow host"
              title="Allow host"
              disabled={!typed.trim() || change.isPending}
            >
              <Plus className="size-4" />
            </Button>
          </form>
          {problem ? (
            <p role="alert" className="text-destructive text-sm">
              {problem}
            </p>
          ) : null}
          {query.isPending ? (
            <p className="text-muted-foreground text-sm">Loading…</p>
          ) : !problem && allowed.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No hosts allowed yet.
            </p>
          ) : (
            <HostList
              hosts={allowed}
              action="remove"
              secretNames={secretNames}
              disabled={change.isPending}
              onChange={change.mutate}
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function HostList({
  hosts,
  action,
  secretNames = [],
  disabled,
  onChange,
}: {
  hosts: Host[];
  action: "allow" | "remove";
  /** The site's secrets, for a list whose hosts may receive them. */
  secretNames?: string[];
  disabled: boolean;
  onChange(change: Change): void;
}) {
  const verb = action === "allow" ? "Allow" : "Remove";
  const Icon = action === "allow" ? Check : Trash2;
  return (
    <ul className="divide-y text-sm">
      {hosts.map((host) => (
        <li
          key={host.origin}
          className="flex items-center justify-between gap-4 py-2"
        >
          <span className="min-w-0 flex-1 break-all">
            {nameOf(host.origin)}
            {host.secretNames.length > 0 ? (
              <span className="text-muted-foreground flex flex-wrap gap-x-3 font-mono text-xs">
                {host.secretNames.map((name) => (
                  <span key={name}>{name}</span>
                ))}
              </span>
            ) : null}
          </span>
          {secretNames.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={`Secrets for ${nameOf(host.origin)}`}
                  title="Secrets sent to this host"
                  disabled={disabled}
                >
                  <KeyRound className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel>Secrets sent to this host</DropdownMenuLabel>
                {secretNames.map((name) => (
                  <DropdownMenuCheckboxItem
                    key={name}
                    className="font-mono"
                    checked={host.secretNames.includes(name)}
                    onCheckedChange={(checked) =>
                      onChange({
                        host: host.origin,
                        action: "secrets",
                        secretNames: checked
                          ? [...host.secretNames, name]
                          : host.secretNames.filter((one) => one !== name),
                        expectedVersion: host.version,
                      })
                    }
                  >
                    {name}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          <Button
            size="icon"
            variant="ghost"
            aria-label={`${verb} ${nameOf(host.origin)}`}
            title={verb}
            disabled={disabled}
            onClick={() =>
              onChange({
                host: host.origin,
                action,
                expectedVersion: host.version,
              })
            }
          >
            <Icon className="size-4" />
          </Button>
        </li>
      ))}
    </ul>
  );
}
