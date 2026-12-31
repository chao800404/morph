/** The page an administrator left to sign in with Google, to come back to. */
const KEY = "google-connect-return";
const PAGES = ["google", "google-ads"] as const;

export function rememberGoogleReturn(page: (typeof PAGES)[number]): void {
  try {
    sessionStorage.setItem(KEY, page);
  } catch {
    // Comes back to the Google page.
  }
}

export function googleReturn(): (typeof PAGES)[number] {
  try {
    const page = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return PAGES.find((one) => one === page) ?? "google";
  } catch {
    return "google";
  }
}
