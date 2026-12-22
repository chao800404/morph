// Shared by Core and the offline artifact tools. A reference names the
// immutable build that first stored the same bytes. It can be any canonical
// artifact path, but only within the same storefront/theme's builds and never
// the manifest itself. The referenced object's recorded digest, size, MIME
// type and ETag are checked again before any read or deployment.
export function publicMediaPath(path) {
  return typeof path === "string" && path.startsWith("runtime/client/") &&
    !/[\\%?#\x00-\x1f]/.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..") &&
    /\.(png|jpe?g|webp|avif|gif|ico|woff2?|ttf|glb|mp4|webm|mp3)$/i.test(path);
}

function referenceableArtifactPath(path) {
  if (typeof path !== "string" || path.length === 0 || path.length > 4096 ||
      path !== path.trim() || path.startsWith("/") || path.includes("\\") ||
      /[\x00-\x1f]/.test(path) || path.toLowerCase() === "manifest.json") return false;
  try {
    const decoded = decodeURIComponent(path);
    if (decoded.startsWith("/") || decoded.includes("\\") || decoded.includes("\0") ||
        decoded.split("/").some((part) => part === "." || part === "..")) return false;
  } catch {
    return false;
  }
  return path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

export function artifactStorageKey(prefix, path, storedBuildId) {
  if (storedBuildId === undefined) return prefix + "/" + path;
  if (!/^storefronts\/[\w-]+\/themes\/[\w-]+\/builds\/[\w-]+$/.test(prefix) ||
      typeof storedBuildId !== "string" || !/^[\w-]+$/.test(storedBuildId) ||
      !referenceableArtifactPath(path)) throw new Error("INVALID_ARTIFACT_REFERENCE");
  return prefix.slice(0, prefix.lastIndexOf("/") + 1) + storedBuildId + "/" + path;
}
