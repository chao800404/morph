import { TanStackDevtools } from "@tanstack/react-devtools";
import { QueryClient } from "@tanstack/react-query";
import {
  HeadContent,
  Scripts,
  createRootRouteWithContext,
} from "@tanstack/react-router";

import { onceInBrowser } from "@/lib/once-in-browser";
import { getAuthIdlePolicy } from "@/server/getAuthIdlePolicy";
import { getPublicURL } from "@/server/getPublicURL";
import { TanStackRouterDevtoolsPanel } from "@tanstack/react-router-devtools";
import appCss from "../styles.css?url";

interface RouterContext {
  queryClient: QueryClient;
  publicURL?: string;
  /** The deployment turns the idle sign-out off (`MORPH_AUTO_LOGOUT=off`). */
  autoLogoutOff?: boolean;
}

// The origin cannot change while a page is open, and `beforeLoad` runs on
// every navigation, so the browser asks for it once. Nothing about the user is
// in it; it is the deployment's address.
const loadPublicURL = onceInBrowser(() => getPublicURL());
// The deployment's setting, likewise fixed while a page is open.
const loadAuthIdlePolicy = onceInBrowser(() => getAuthIdlePolicy());

export const Route = createRootRouteWithContext<RouterContext>()({
  head: () => ({
    meta: [
      {
        charSet: "utf-8",
      },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1",
      },
      {
        title: "TanStack Start Starter",
      },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
    ],
  }),
  beforeLoad: async () => {
    try {
      const [publicURL, idlePolicy] = await Promise.all([
        loadPublicURL(),
        loadAuthIdlePolicy().catch(() => ({ autoLogoutOff: false })),
      ]);

      return {
        publicURL,
        autoLogoutOff: idlePolicy.autoLogoutOff,
      };
    } catch (error) {
      console.error("Error loading root context:", error);
      return {
        publicURL: "",
        autoLogoutOff: false,
      };
    }
  },
  notFoundComponent: DefaultNotFound,
  shellComponent: RootDocument,
});

function DefaultNotFound() {
  return (
    <div className="flex h-[calc(100vh-4rem)] w-full items-center justify-center p-4">
      <div className="text-center">
        <h1 className="text-4xl font-bold">404</h1>
        <p className="mt-2 text-muted-foreground">Page not found</p>
      </div>
    </div>
  );
}

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body suppressHydrationWarning>
        {children}
        <TanStackDevtools
          config={{
            position: "bottom-right",
          }}
          plugins={[
            {
              name: "Tanstack Router",
              render: <TanStackRouterDevtoolsPanel />,
            },
          ]}
        />
        <Scripts />
      </body>
    </html>
  );
}
