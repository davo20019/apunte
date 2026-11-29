// File keys are the paths attachments live under (`/files/<key>`). Shared by the server, the
// export script and the web exporter.

const KEY_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export function isValidFileKey(key: string): boolean {
  if (key.length < 1 || key.length > 200) return false;
  if (!KEY_RE.test(key)) return false;
  for (const segment of key.split("/")) {
    if (segment === "." || segment === "..") return false;
  }
  return true;
}
