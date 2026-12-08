import {
  isBinaryThemeFile,
  type StorefrontThemeFileTreeNode,
  type StorefrontThemeWorkspaceEntryDTO,
} from "./dto/storefront-theme-file.dto";

/**
 * The file tree of a workspace. Client-safe (no server imports) because the
 * editor extends the tree it already holds when the server confirms a new
 * page, and must build it the way the server list does.
 */
export function buildFileTree(
  files: readonly StorefrontThemeWorkspaceEntryDTO[],
): StorefrontThemeFileTreeNode[] {
  const root: StorefrontThemeFileTreeNode[] = [];

  for (const file of files) {
    const parts = file.path.split("/");
    let currentLevel = root;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      // `"a//b".split("/")` yields an empty segment, which would create an
      // unnamed tree node that no path can address.
      if (!part) continue;
      const isFile = i === parts.length - 1;
      const currentPath = parts.slice(0, i + 1).join("/");

      const found = currentLevel.find((node) => node.name === part);
      const existing: StorefrontThemeFileTreeNode = found ?? {
        name: part,
        path: currentPath,
        isDirectory: !isFile,
        mimeType: isFile ? file.mimeType : undefined,
        size: isFile
          ? isBinaryThemeFile(file)
            ? file.sizeBytes
            : file.content.length
          : undefined,
        ...(isFile && isBinaryThemeFile(file)
          ? { encoding: "binary" as const }
          : {}),
        children: isFile ? undefined : [],
      };
      if (!found) currentLevel.push(existing);

      if (!isFile && existing.children) {
        currentLevel = existing.children;
      }
    }
  }

  // Sort: directories first, then alphabetical
  const sortNodes = (nodes: StorefrontThemeFileTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.isDirectory && !b.isDirectory) return -1;
      if (!a.isDirectory && b.isDirectory) return 1;
      return a.name.localeCompare(b.name);
    });
    for (const node of nodes) {
      if (node.children) {
        sortNodes(node.children);
      }
    }
  };

  sortNodes(root);
  return root;
}
