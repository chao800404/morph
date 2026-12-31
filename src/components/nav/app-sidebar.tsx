import { ArrowBigLeftDash, SettingsIcon } from "lucide-react";
import { clearStoredReturnPath } from "@/lib/auth/return-path";
import * as React from "react";

import client from "@/auth/authClient";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenuButton,
  SidebarSingleMenuItem,
} from "@/components/ui/sidebar";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { Suspense } from "react";
import { LogoF } from "../logo/logo";
import { getRedirectedPath } from "../pathname-history/pathname-history";
import { DashboardSearch } from "../search/dashboard-search";
import { NavHeader } from "./nav-header";
import { NavMain } from "./nav-main";
import { NavUser, NavUserProps } from "./nav-user";

type Props = React.ComponentProps<typeof Sidebar> &
  NavUserProps & {
    storeName: string;
    showSettings?: boolean;
    sideData?: NavMainProps[];
    publicURL: string;
    activePathname: string;
    /** The current search state, for entries that link with one. */
    activeSearch?: Readonly<Record<string, unknown>>;
  };

function AppSidebarComponent({
  storeName,
  user,
  sideData,
  showSettings = true,
  publicURL,
  activePathname,
  activeSearch,
  ...props
}: Props) {
  const navigate = useNavigate();
  const router = useRouter();

  const handleBackToDashboard = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    const redirectedPath = getRedirectedPath();
    console.log(redirectedPath);
    if (redirectedPath) navigate({ to: redirectedPath });
    else navigate({ to: "/dashboard" });
  };

  return (
    <Sidebar {...props}>
      <SidebarHeader className="h-14 border-b border-dashed items-center justify-center p-2">
        {showSettings ? (
          <NavHeader>
            <div className="flex relative items-center gap-2 justify-between">
              <div className="w-8 h-8 z-20 absolute -left-1.5 border border-zinc-700 rounded-md shadow-2xs mx-auto">
                <LogoF size="auto" />
              </div>
              <div className="text-sm leading-tight flex min-w-0">
                <span className="w-8 block" />
                <span className="truncate font-medium text-foreground" title={storeName}>{storeName}</span>
              </div>
            </div>
          </NavHeader>
        ) : (
          <SidebarSingleMenuItem className="text-zinc-800 text-base font-bold dark:text-zinc-300">
            <SidebarMenuButton asChild>
              <Link onClick={handleBackToDashboard} to="/dashboard">
                <ArrowBigLeftDash />
                <span>Settings</span>
              </Link>
            </SidebarMenuButton>
          </SidebarSingleMenuItem>
        )}
      </SidebarHeader>
      <SidebarContent>
        <Suspense>
          <DashboardSearch />
          {sideData?.map((data, idx) => (
            <NavMain
              title={data.title}
              key={`${data.title}-${idx}`}
              items={data.items}
              activePathname={activePathname}
              activeSearch={activeSearch}
            />
          ))}
        </Suspense>
      </SidebarContent>
      <SidebarFooter className="p-0">
        {showSettings && (
          <SidebarSingleMenuItem className="p-2 text-zinc-600 dark:text-zinc-400">
            <SidebarMenuButton asChild>
              <Link to="/dashboard/settings">
                <SettingsIcon />
                <span>Settings</span>
              </Link>
            </SidebarMenuButton>
          </SidebarSingleMenuItem>
        )}
        <div className="border-t p-2 border-dashed h-14 items-center justify-center flex">
          <NavUser
            user={user}
            signout={async () => {
              // Signing out deliberately is not an interrupted session, so the
              // next sign-in should land on the dashboard rather than resume a
              // path the user chose to leave.
              clearStoredReturnPath();
              await client(publicURL).signOut();
              router.invalidate();
            }}
          />
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}

/**
 * Route content changes frequently, while the sidebar shell only changes when
 * switching between the dashboard and Settings or when its config/user does.
 * Stable props from the dashboard layout keep header, search and footer from
 * joining every collection navigation render. Active rows subscribe below in
 * `NavMain` at item granularity.
 */
export const AppSidebar = React.memo(AppSidebarComponent);
