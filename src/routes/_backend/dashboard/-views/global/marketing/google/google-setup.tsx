import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { saveGoogleClient } from "@/server/settings/google-insights.serverFn";
import { googleInsightsQueries } from "@queries/google-insights.queries";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";

/** One page of Google's that turns all three on, in a project chosen there. */
export const ENABLE_APIS_URL =
  "https://console.cloud.google.com/flows/enableapi?apiid=analyticsadmin.googleapis.com,analyticsdata.googleapis.com,searchconsole.googleapis.com,siteverification.googleapis.com";

/** What is done once in the merchant's own Google Cloud project. */
export function GoogleSetup({
  redirectUri,
  clientId,
}: {
  redirectUri: string;
  clientId: string | null;
}) {
  const client = useQueryClient();
  const [id, setId] = useState(clientId ?? "");
  const [secret, setSecret] = useState("");
  const save = useMutation({
    mutationFn: () =>
      saveGoogleClient({ data: { clientId: id, clientSecret: secret } }),
    onSuccess: (result) => {
      if (!result.success) {
        toast.error(result.message);
        return;
      }
      setSecret("");
      toast.success("Saved. Now connect Google.");
      return client.invalidateQueries({
        queryKey: googleInsightsQueries.all(),
      });
    },
    onError: () => toast.error("Could not save the client. Try again later."),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(redirectUri);
      toast.success("Address copied");
    } catch {
      toast.error("Copy failed. Select and copy the address manually.");
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Set up once</CardTitle>
        <CardDescription>
          In your own Google Cloud project. After this, connecting is one
          button.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6 pt-6">
        <ol className="list-decimal space-y-3 pl-5 text-sm">
          <li>
            <Outside href={ENABLE_APIS_URL}>Enable the four APIs</Outside> in a
            new or existing project. Stay in that project for every step.
          </li>
          <li>
            On the{" "}
            <Outside href="https://console.cloud.google.com/auth/overview">
              Google Auth Platform
            </Outside>
            , get started with an <strong>External</strong> audience, then{" "}
            <Outside href="https://console.cloud.google.com/auth/audience">
              publish the app
            </Outside>
            . Publishing needs the addresses of your home page, privacy policy and
            terms on its Branding page. Without them, add your own Google
            account under Test users instead; the connection then ends after 7
            days. With neither, Google answers &ldquo;403:
            access_denied&rdquo;.
          </li>
          <li>
            <Outside href="https://console.cloud.google.com/auth/clients/create">
              Create a client
            </Outside>{" "}
            and choose <strong>Web application</strong> as its type. Leave{" "}
            <strong>Authorized JavaScript origins</strong> empty. Lower down,
            under <strong>Authorized redirect URIs</strong>, press{" "}
            <strong>Add URI</strong> and paste this address:
            <div className="mt-2 flex items-center gap-2">
              <Input
                readOnly
                aria-label="Redirect URI"
                value={redirectUri}
                onFocus={(event) => event.target.select()}
              />
              <Button
                size="icon"
                variant="outline"
                aria-label="Copy the redirect URI"
                title="Copy the redirect URI"
                onClick={() => void copy()}
              >
                <Copy className="size-4" />
              </Button>
            </div>
          </li>
          <li>
            Press <strong>Create</strong>. Google then shows the client&apos;s
            ID and secret: copy both right away, as the secret may not be shown
            in full again. Save them here.
          </li>
          <li>
            Connect Google. It warns that the app is not verified: that is your
            own app, so continue, and <strong>tick every box</strong> it shows.
          </li>
        </ol>
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="google-client-id">Client ID</Label>
            <Input
              id="google-client-id"
              required
              autoComplete="off"
              placeholder="….apps.googleusercontent.com"
              value={id}
              onChange={(event) => setId(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="google-client-secret">Client secret</Label>
            <Input
              id="google-client-secret"
              type="password"
              required
              autoComplete="off"
              placeholder={clientId ? "•••••••••••• Saved" : undefined}
              aria-describedby={
                clientId ? "google-client-secret-saved" : undefined
              }
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
            />
            {clientId ? (
              <p
                id="google-client-secret-saved"
                className="text-xs text-muted-foreground"
              >
                The secret is saved and never shown again. Enter one only to
                replace it.
              </p>
            ) : null}
          </div>
          <Button
            type="submit"
            variant={clientId ? "outline" : "default"}
            disabled={save.isPending}
          >
            {clientId ? "Replace" : "Save"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

const Outside = ({ href, children }: { href: string; children: ReactNode }) => (
  <a
    href={href}
    target="_blank"
    rel="noreferrer"
    className="underline underline-offset-4"
  >
    {children}
  </a>
);
