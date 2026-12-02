import { sha256 } from "../compiler/theme-compiler-hasher";
import type {
  RouteManifestPage,
  StartRouteManifest,
  StartRouteManifestConfig,
  StartRouteManifestNode,
} from "./route-manifest";
// From the key module, not route-manifest.ts: this file is bundled for the
// container, which must not carry the validator's schema library.
import {
  ROUTE_MANIFEST_SCHEMA,
  START_OWN_GENERATOR_PLUGINS,
  START_ROOT_ROUTE_ID,
  SUPPORTED_ROUTE_GENERATORS,
} from "./route-manifest-key";

/**
 * The Start adapter: `@tanstack/router-generator`'s crawl result, as a route
 * manifest (design-route-manifest.md section 2, correction C1).
 *
 * It reads the generator's internal `RouteNode`s, which TanStack does not
 * document, so every field it needs is checked where it is read and a
 * missing one throws `ROUTE_MANIFEST_SHAPE` instead of a guess. The contract
 * test (route-manifest-start-contract.test.ts) runs it against each exact
 * generator version Morph supports and compares the result with the route
 * tree that version wrote.
 *
 * Morph derives no route rule here. A route is named by the generator's
 * `routePath` (the id `FileRoutesById` uses), never by `fullPath`, which on
 * a `RouteNode` is a filesystem path. The page at a path is asked of
 * TanStack's router: the adapter mounts the crawled nodes the way the
 * generated tree mounts them, with no Theme code and the router's default
 * options, and records the route each node's own path ends on.
 *
 * Pure: no filesystem, no Node API. The generator and the router come from
 * the caller, so the code that runs beside the generator can use it as is.
 */

export class RouteManifestShapeError extends Error {
  readonly code = "ROUTE_MANIFEST_SHAPE";
  constructor(detail: string) {
    super(
      `ROUTE_MANIFEST_SHAPE: the route generator's result is not what Morph's adapter reads (${detail})`,
    );
    this.name = "RouteManifestShapeError";
  }
}

/** The fields of the generator's `RouteNode` the adapter reads. */
export type StartCrawlRouteNode = {
  /** Relative to the routes directory. */
  filePath: string;
  /** The route id. */
  routePath?: string;
  /** The id relative to the parent's: what the generated tree passes as `id`. */
  path?: string;
  /** The URL path relative to the parent's: what the generated tree passes as `path`. */
  cleanedPath?: string;
  isNonPath?: boolean;
  isVirtual?: boolean;
  _fsRouteType: string;
  parent?: StartCrawlRouteNode;
  children?: StartCrawlRouteNode[];
};

/** `await generator.getCrawlingResult()`. */
export type StartCrawlResult = {
  rootRouteNode: StartCrawlRouteNode;
  acc: {
    routeNodes: StartCrawlRouteNode[];
    routePiecesByPath: Record<
      string,
      Partial<Record<string, StartCrawlRouteNode>>
    >;
  };
};

type MountedRoute = {
  id: string;
  fullPath: string;
  addChildren: (children: MountedRoute[]) => unknown;
};

/**
 * The router the probe mounts the nodes in: the Theme's own TanStack router
 * package (`createRootRoute`, `createFileRoute`, `createRouter`,
 * `createMemoryHistory`), with its default options. The same four calls a
 * generated route tree and a Theme's `router.tsx` make.
 */
export type StartRouterRuntime = {
  createRootRoute: (options: Record<string, never>) => MountedRoute;
  createFileRoute: (id: string) => (options: Record<string, never>) => {
    update: (options: {
      id: string;
      path?: string;
      getParentRoute: () => MountedRoute;
    }) => MountedRoute;
  };
  createMemoryHistory: (options: { initialEntries: string[] }) => unknown;
  createRouter: (options: { routeTree: MountedRoute; history: unknown }) => {
    routesById: Record<string, MountedRoute | undefined>;
    matchRoutes: (
      pathname: string,
    ) => ReadonlyArray<{
      routeId: string;
      /** The not-found mark since router-core 1.171.35. */
      _notFound?: boolean;
      /** The same mark in earlier routers. */
      globalNotFound?: boolean;
    }>;
  };
};

/** The generator's id for the root in `routePiecesByPath`. */
const ROOT_PIECES_PATH = "/__root";
const PIECES = [
  "lazy",
  "loader",
  "component",
  "pendingComponent",
  "errorComponent",
  "notFoundComponent",
] as const;
/** What a `$param`, `{-$param}` or `$` segment is probed with. */
const PROBE_PARAM = "morph-route-probe";

const posix = (value: string) => value.replace(/\\/g, "/");

function stringField(owner: object, field: string, of: string): string {
  const value = (owner as Record<string, unknown>)[field];
  if (typeof value !== "string") {
    throw new RouteManifestShapeError(`${of} has no string "${field}"`);
  }
  return value;
}

function tokenOf(value: unknown, option: string) {
  if (typeof value === "string") return value;
  if (value instanceof RegExp)
    return { regex: value.source, flags: value.flags };
  if (
    value &&
    typeof value === "object" &&
    typeof (value as { regex?: unknown }).regex === "string"
  ) {
    const flags = (value as { flags?: unknown }).flags;
    return {
      regex: (value as { regex: string }).regex,
      flags: typeof flags === "string" ? flags : "",
    };
  }
  throw new RouteManifestShapeError(`config.${option} is no token`);
}

/**
 * The effective config's route-deciding options (C2), from what the
 * generator's own `getConfig` resolved for `root`.
 *
 * `virtualRouteConfig` and generator plugins make the route set depend on
 * code outside the routes directory; they stay refused in v1. The plugins
 * Start adds to its own generator (`START_OWN_GENERATOR_PLUGINS`) only
 * observe a run and are accepted: without them no manifest could be recorded
 * through Start at all.
 *
 * This reads options only. A `__virtual.*` file inside the routes directory
 * does the same from within it, and the generator executes it during the
 * crawl, so it cannot be refused from a crawl result: whoever runs the
 * generator refuses the source first (`startVirtualRouteConfigFiles`,
 * route-manifest.ts; `routeManifestInputDigest` throws on one).
 */
export function startRouteManifestConfig(
  effective: Readonly<Record<string, unknown>>,
  root: string,
): StartRouteManifestConfig {
  if (effective.virtualRouteConfig !== undefined) {
    throw new RouteManifestShapeError(
      "virtualRouteConfig is not supported: the routes must come from the routes directory",
    );
  }
  if (effective.plugins !== undefined && !Array.isArray(effective.plugins)) {
    throw new RouteManifestShapeError("config.plugins is no list");
  }
  for (const plugin of (effective.plugins as unknown[] | undefined) ?? []) {
    const name = (plugin as { name?: unknown } | null)?.name;
    if (typeof name !== "string" || !START_OWN_GENERATOR_PLUGINS.includes(name)) {
      throw new RouteManifestShapeError(
        "generator plugins are not supported, other than the ones Start adds itself",
      );
    }
  }
  const base = posix(root).replace(/\/+$/, "");
  const absolute = posix(stringField(effective, "routesDirectory", "config"));
  if (!absolute.startsWith(`${base}/`)) {
    throw new RouteManifestShapeError(
      "config.routesDirectory is not inside the workspace",
    );
  }
  const optional = (option: string) => {
    const value = effective[option];
    if (value === undefined || value === "") return null;
    if (typeof value !== "string") {
      throw new RouteManifestShapeError(`config.${option} is no string`);
    }
    return value;
  };
  const target = effective.target;
  if (target !== "react" && target !== "solid" && target !== "vue") {
    throw new RouteManifestShapeError("config.target is no known target");
  }
  const scaffolding = effective.customScaffolding as
    { routeTemplate?: unknown; lazyRouteTemplate?: unknown } | undefined;
  return {
    routesDirectory: absolute.slice(base.length + 1).replace(/\/+$/, ""),
    routeFilePrefix: optional("routeFilePrefix"),
    routeFileIgnorePrefix: stringField(
      effective,
      "routeFileIgnorePrefix",
      "config",
    ),
    routeFileIgnorePattern: optional("routeFileIgnorePattern"),
    routeToken: tokenOf(effective.routeToken, "routeToken"),
    indexToken: tokenOf(effective.indexToken, "indexToken"),
    target,
    customScaffoldingDigest:
      scaffolding?.routeTemplate === undefined &&
      scaffolding?.lazyRouteTemplate === undefined
        ? null
        : sha256(
            JSON.stringify([
              scaffolding.routeTemplate ?? null,
              scaffolding.lazyRouteTemplate ?? null,
            ]),
          ),
  };
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** `/shop/` and `/shop` are one address; the root stays `/`. */
const trimTrailingSlash = (path: string) =>
  path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;

/** A route's own path with every param given a value, to ask the router about. */
function probePathOf(fullPath: string): string {
  return fullPath
    .split("/")
    .map((segment) => {
      if (!segment.includes("$")) return segment;
      if (segment.startsWith("$")) return PROBE_PARAM;
      // `prefix{$param}suffix` and `{-$param}`.
      return segment.replace(/\{-?\$[^}]*\}/g, PROBE_PARAM);
    })
    .join("/");
}

/**
 * The manifest for one generator run.
 *
 * `crawl` is `await generator.getCrawlingResult()`, undefined when the run
 * threw before crawling (no root route). `error` is the message `run()`
 * threw, or null. A run that threw records the error and nothing else: no
 * node and no page is claimed from a tree the generator refused (two files
 * at one path crawl to two routes with one id, which no router mounts).
 */
export function startRouteManifestFromCrawl(input: {
  generatorVersion: string;
  config: StartRouteManifestConfig;
  inputDigest: string;
  crawl: StartCrawlResult | undefined;
  error: string | null;
  runtime: StartRouterRuntime;
}): StartRouteManifest {
  const header = {
    schema: ROUTE_MANIFEST_SCHEMA,
    framework: "tanstack-start",
    generator: {
      name: SUPPORTED_ROUTE_GENERATORS["tanstack-start"].name,
      version: input.generatorVersion,
    },
    config: input.config,
    inputDigest: input.inputDigest,
  } as const;
  if (input.error !== null) {
    return { ...header, status: { error: input.error }, nodes: [], pages: [] };
  }
  if (!input.crawl) {
    throw new RouteManifestShapeError("no crawl result and no error");
  }

  const { rootRouteNode, acc } = input.crawl;
  if (
    !rootRouteNode ||
    !Array.isArray(acc?.routeNodes) ||
    !acc.routePiecesByPath
  ) {
    throw new RouteManifestShapeError(
      "the crawl result has no root, nodes or pieces",
    );
  }
  const sourceFile = (node: StartCrawlRouteNode, of: string) =>
    `${input.config.routesDirectory}/${posix(stringField(node, "filePath", of))}`;
  const piecesAt = (routePath: string) => {
    const found = acc.routePiecesByPath[routePath];
    if (!found) return undefined;
    const pieces: NonNullable<StartRouteManifestNode["pieces"]> = {};
    for (const piece of PIECES) {
      const node = found[piece];
      if (node)
        pieces[piece] = sourceFile(node, `the ${piece} piece of ${routePath}`);
    }
    return pieces;
  };

  // Parents before children, as the generated tree declares them.
  const crawled = [...acc.routeNodes];
  const idOf = (node: StartCrawlRouteNode) =>
    stringField(node, "routePath", "a route node");
  const depth = (node: StartCrawlRouteNode): number =>
    node.parent ? depth(node.parent) + 1 : 0;
  crawled.sort((a, b) => depth(a) - depth(b) || compareText(idOf(a), idOf(b)));

  const root = input.runtime.createRootRoute({});
  const mounted = new Map<StartCrawlRouteNode, MountedRoute>();
  const childrenOf = new Map<MountedRoute, MountedRoute[]>();
  for (const node of crawled) {
    const of = `route ${idOf(node)}`;
    const parent = node.parent ? mounted.get(node.parent) : root;
    if (!parent) {
      throw new RouteManifestShapeError(
        `${of} has a parent that is not a crawled route`,
      );
    }
    // What the generated tree does with each route: a file route of the id,
    // updated with the id and the path relative to its parent.
    const hasPath =
      !node.isNonPath ||
      (node._fsRouteType === "pathless_layout" && Boolean(node.cleanedPath));
    const route = input.runtime
      .createFileRoute(idOf(node))({})
      .update({
        id: stringField(node, "path", of),
        ...(hasPath ? { path: stringField(node, "cleanedPath", of) } : {}),
        getParentRoute: () => parent,
      });
    mounted.set(node, route);
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), route]);
  }
  const attach = (route: MountedRoute) => {
    const own = childrenOf.get(route);
    if (!own) return;
    own.forEach(attach);
    route.addChildren(own);
  };
  attach(root);
  const router = input.runtime.createRouter({
    routeTree: root,
    history: input.runtime.createMemoryHistory({ initialEntries: ["/"] }),
  });

  const nodes: StartRouteManifestNode[] = [
    {
      id: START_ROOT_ROUTE_ID,
      fullPath: "/",
      filePath: sourceFile(rootRouteNode, "the root route"),
      parentId: null,
      kind: "root",
      virtual: false,
      ...(piecesAt(ROOT_PIECES_PATH)
        ? { pieces: piecesAt(ROOT_PIECES_PATH) }
        : {}),
    },
  ];
  for (const node of crawled) {
    const id = idOf(node);
    const route = mounted.get(node)!;
    // The router gives the mounted route the id the generator gave the file,
    // or the adapter no longer mounts what the generated tree mounts.
    if (route.id !== id || router.routesById[id] !== route) {
      throw new RouteManifestShapeError(
        `route ${id} mounts as "${route.id}" in the router`,
      );
    }
    const pieces = piecesAt(id);
    nodes.push({
      id,
      fullPath: route.fullPath,
      filePath: sourceFile(node, `route ${id}`),
      parentId: node.parent ? idOf(node.parent) : START_ROOT_ROUTE_ID,
      kind: node.isNonPath
        ? "pathless"
        : id.endsWith("/")
          ? "index"
          : node.children?.length
            ? "layout"
            : "route",
      virtual: node.isVirtual === true,
      ...(pieces ? { pieces } : {}),
    });
  }
  if (new Set(nodes.map((node) => node.id)).size !== nodes.length) {
    throw new RouteManifestShapeError("two crawled routes have one id");
  }

  // The page at each route's own path is the route the router ends on there.
  const pages = new Map<string, RouteManifestPage>();
  for (const node of nodes) {
    if (node.id === START_ROOT_ROUTE_ID) continue;
    const matches = router.matchRoutes(probePathOf(node.fullPath));
    const leaf = matches[matches.length - 1];
    if (
      !leaf ||
      leaf.routeId === START_ROOT_ROUTE_ID ||
      matches.some((match) => match._notFound || match.globalNotFound)
    ) {
      continue;
    }
    const page = {
      path: trimTrailingSlash(node.fullPath),
      routeId: leaf.routeId,
      dynamic: node.fullPath.includes("$"),
    };
    pages.set(`${page.path}\n${page.routeId}`, page);
  }
  return {
    ...header,
    status: "ok",
    nodes,
    pages: [...pages.values()].sort(
      (a, b) =>
        compareText(a.path, b.path) || compareText(a.routeId, b.routeId),
    ),
  };
}
