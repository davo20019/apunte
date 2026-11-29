// "Share → Apunte" from another app arrives at /share?title=&text=&url= (the manifest's share
// target). It becomes a new note: the title as a heading, then the text, then the link.

export interface SharedContent {
  title: string;
  text: string;
  url: string;
}

export function composeShared({ title, text, url }: SharedContent): string {
  const heading = title.replace(/\s+/g, " ").trim();
  const body = text.trim();
  const link = url.trim();
  const parts: string[] = [];
  if (heading) parts.push(`# ${heading}`);
  if (body && body !== heading) parts.push(body);
  if (link && !body.includes(link)) parts.push(link);
  return parts.join("\n\n");
}

const KEY = "apunte:share";

/** Keeps shared text across a sign-in. */
export function stashShare(body: string): void {
  try {
    sessionStorage.setItem(KEY, body);
  } catch {
    // Storage is optional; signed-in shares never need it.
  }
}

/** The pending shared text, removed as it is read; null when there is none. */
export function takeShare(): string | null {
  try {
    const body = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return body;
  } catch {
    return null;
  }
}
