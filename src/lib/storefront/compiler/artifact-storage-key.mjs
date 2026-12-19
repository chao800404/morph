// Shared by Core and the offline artifact tools. References are one hop,
// to identical public media paths within this theme's immutable builds.
export function publicMediaPath(path) {
  return typeof path === "string" && path.startsWith("runtime/client/") &&
    !/[\\%?#\x00-\x1f]/.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..") &&
    /\.(png|jpe?g|webp|avif|gif|ico|woff2?|ttf|glb|mp4|webm|mp3)$/i.test(path);
}

export function artifactStorageKey(prefix, path, storedBuildId) {
  if (storedBuildId === undefined) return prefix + "/" + path;
  if (!/^storefronts\/[\w-]+\/themes\/[\w-]+\/builds\/[\w-]+$/.test(prefix) ||
      typeof storedBuildId !== "string" || !/^[\w-]+$/.test(storedBuildId) ||
      !publicMediaPath(path)) throw new Error("INVALID_ARTIFACT_REFERENCE");
  return prefix.slice(0, prefix.lastIndexOf("/") + 1) + storedBuildId + "/" + path;
}
