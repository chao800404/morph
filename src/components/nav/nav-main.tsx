import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { Link } from "@tanstack/react-router";
import { getIconByName } from "../icon-map";

type ActiveSearch = Readonly<Record<string, unknown>>;

export function NavMain({
  items,
  title,
  activePathname,
  activeSearch,
}: NavMainProps & { activePathname: string; activeSearch?: ActiveSearch }) {
  return (
    <SidebarGroup>
      <SidebarGroupLabel>{title}</SidebarGroupLabel>
      <SidebarMenu className="text-zinc-600 dark:text-zinc-400">
        {items?.map((item) => (
          <NavMainItem
            key={item.title}
            item={item}
            activePathname={activePathname}
            activeSearch={activeSearch}
          />
        ))}
      </SidebarMenu>
    </SidebarGroup>
  );
}

const NavMainItem = ({
  item,
  activePathname,
  activeSearch,
}: {
  item: NavMainProps["items"][number];
  activePathname: string;
  activeSearch?: ActiveSearch;
}) => {
  const { state, isMobile } = useSidebar();
  const isPathActive = (url: string) =>
    activePathname === url || activePathname.startsWith(`${url}/`);
  // An entry that links with search state is active only under that state:
  // the content collections share one path.
  const isSubActive = (subItem: { url: string; search?: Record<string, string> }) =>
    isPathActive(subItem.url) &&
    Object.entries(subItem.search ?? {}).every(
      ([key, value]) => activeSearch?.[key] === value,
    );
  const activeSubIndex = item.items?.findIndex(isSubActive) ?? -1;
  const direct = isPathActive(item.url);
  const hasActiveSub = activeSubIndex >= 0;
  const isOpen = direct || hasActiveSub;
  // Only the current entry is selected. The parent stands in for its sub entry
  // while the sidebar shows icons only and the sub entries are hidden.
  const subEntriesHidden = state === "collapsed" && !isMobile;
  const isActive = hasActiveSub
    ? subEntriesHidden
    : Boolean(item.isActive || direct);
  const Icon =
    typeof item.icon === "string" ? getIconByName(item.icon) : item.icon;

  return (
    <Collapsible asChild open={isOpen}>
      <SidebarMenuItem>
        <SidebarMenuButton asChild tooltip={item.title} isActive={isActive}>
          <Link to={item.url}>
            {item.icon && <Icon />}
            <span>{item.title}</span>
          </Link>
        </SidebarMenuButton>
        {item.items?.length ? (
          <>
            <CollapsibleContent>
              <SidebarMenuSub>
                {item.items?.map((subItem, index) => {
                  return (
                    <SidebarMenuSubItem
                      showLine={activeSubIndex > index}
                      key={`${subItem.url}?${JSON.stringify(subItem.search ?? {})}`}
                      isActive={index === activeSubIndex}
                    >
                      <SidebarMenuSubButton
                        isActive={index === activeSubIndex}
                        asChild
                      >
                        <Link to={subItem.url} search={subItem.search}>
                          <span>{subItem.title}</span>
                        </Link>
                      </SidebarMenuSubButton>
                    </SidebarMenuSubItem>
                  );
                })}
              </SidebarMenuSub>
            </CollapsibleContent>
          </>
        ) : null}
      </SidebarMenuItem>
    </Collapsible>
  );
};
