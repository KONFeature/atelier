/**
 * The address an agent's link may open, or undefined to show it as text: only
 * `https:` and `mailto:`, and never a sandbox's own page, which an agent
 * controls. No known sandbox domain means no link at all.
 */
export function safeHref(
  href: string,
  sandboxDomain: string | undefined,
): string | undefined {
  if (!sandboxDomain) return undefined;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  if (url.protocol === "mailto:") return url.href;
  if (url.protocol !== "https:") return undefined;
  const host = url.hostname.replace(/\.+$/, "");
  const domain = sandboxDomain.toLowerCase();
  return host === domain || host.endsWith(`.${domain}`) ? undefined : url.href;
}
