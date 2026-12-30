// @vitest-environment jsdom
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sidebar = vi.hoisted(() => ({ state: "expanded", isMobile: false }));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, search: _search, children, ...rest }: Record<string, unknown>) => (
    <a href={to as string} {...rest}>
      {children as ReactNode}
    </a>
  ),
}));

vi.mock("@/components/ui/sidebar", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Button = ({ isActive, children }: { isActive?: boolean; children?: ReactNode }) => (
    <div data-active={Boolean(isActive)}>{children}</div>
  );
  return {
    SidebarGroup: Box,
    SidebarGroupLabel: Box,
    SidebarMenu: Box,
    SidebarMenuItem: Box,
    SidebarMenuSub: Box,
    SidebarMenuSubItem: Box,
    SidebarMenuButton: Button,
    SidebarMenuSubButton: Button,
    useSidebar: () => sidebar,
  };
});

import { NavMain } from "./nav-main";

const items = [
  {
    title: "Products",
    url: "/dashboard/products",
    items: [
      { title: "Collections", url: "/dashboard/products/collections" },
      { title: "Tags", url: "/dashboard/products/tags" },
    ],
  },
] as unknown as Parameters<typeof NavMain>[0]["items"];

function selected(pathname: string) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <NavMain title="Content" items={items} activePathname={pathname} />,
  );
  return [...host.querySelectorAll('[data-active="true"]')].map((node) => node.textContent);
}

describe("NavMain selection", () => {
  beforeEach(() => {
    sidebar.state = "expanded";
    sidebar.isMobile = false;
  });

  it("selects only the current sub entry, not its parent", () => {
    expect(selected("/dashboard/products/collections")).toEqual(["Collections"]);
  });

  it("selects the parent on its own page and on pages no sub entry covers", () => {
    expect(selected("/dashboard/products")).toEqual(["Products"]);
    expect(selected("/dashboard/products/prod_1")).toEqual(["Products"]);
  });

  it("selects the parent while the sidebar is icons only, where sub entries are hidden", () => {
    sidebar.state = "collapsed";
    expect(selected("/dashboard/products/collections")).toContain("Products");
  });

  it("selects only the sub entry in the mobile sheet, which always shows sub entries", () => {
    sidebar.state = "collapsed";
    sidebar.isMobile = true;
    expect(selected("/dashboard/products/collections")).toEqual(["Collections"]);
  });
});
