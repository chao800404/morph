type NavMainProps = {
    title: string;
    items: {
        title: string;
        url: string;
        icon?: LucideIcon;
        isActive?: boolean;
        customName?: string;
        items?: {
            title: string;
            url: string;
            /**
             * Search state the entry links with. Entries sharing one `url`
             * are told apart by it, and it decides which one is active.
             */
            search?: Record<string, string>;
        }[];
    }[];
};
