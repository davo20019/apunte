import { decodeHtmlEntities, htmlToMarkdown } from "./html-to-md";
import {
  contentTypeFor,
  decodeUtf8,
  extensionForMime,
  fileKey,
  type ImportPlan,
  md5Hex,
  type PlannedFile,
  type PlannedNote,
  readExportSource,
  type SkippedEntry,
  sha256Hex,
  stableUuid,
} from "./import-common";

// Evernote .enex exports to an import plan. An .enex file is XML: <en-export> holds <note>s, each
// with a title, dates, tags, ENML <content> (usually in CDATA) and base64 <resource>s that the
// content points at with <en-media hash="md5">. The XML is scanned once with indexOf (no regexes
// over the large <content> and <data> blocks), so the work is linear in the file size.

export interface EnexResource {
  data: Uint8Array;
  md5: string;
  mime: string;
  fileName: string | null;
}

export interface EnexNote {
  title: string;
  content: string;
  createdAt?: number;
  updatedAt?: number;
  tags: string[];
  author?: string;
  sourceUrl?: string;
  resources: EnexResource[];
}

/** Reads an .enex file, a folder of them, or a zip (inner zips unpacked). */
export function readEvernoteExport(source: string): Promise<Map<string, Uint8Array>> {
  return readExportSource(source, { unpackInnerZips: true });
}

const BASIC_TIMESTAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/;

/** `20230510T142311Z` (or without the Z, still UTC) or ISO-8601 to Unix ms; undefined if invalid. */
export function parseEnexTimestamp(raw: string): number | undefined {
  const text = raw.trim();
  if (text === "" || text.length > 64) return undefined;
  const basic = BASIC_TIMESTAMP.exec(text);
  if (basic) {
    const [year, month, day, hour, minute, second] = basic.slice(1).map(Number) as number[];
    if (
      year === undefined ||
      month === undefined ||
      day === undefined ||
      hour === undefined ||
      minute === undefined ||
      second === undefined
    ) {
      return undefined;
    }
    if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
      return undefined;
    }
    const ms = Date.UTC(year, month - 1, day, hour, minute, second);
    // Date.UTC rolls 31 February over into March; a round trip catches that.
    if (new Date(ms).getUTCDate() !== day) return undefined;
    return ms;
  }
  // Only fall back for strings that look like ISO dates, not anything Date.parse accepts.
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

// --- XML scanning -------------------------------------------------------------------------------

interface XmlElement {
  tag: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  /** Decoded text and CDATA directly inside the element, in order. */
  text: string[];
}

function isSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\n" || ch === "\t" || ch === "\r";
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const n = raw.length;
  let i = 0;
  while (i < n) {
    while (i < n && (isSpace(raw[i]) || raw[i] === "/")) i++;
    const start = i;
    while (i < n && !isSpace(raw[i]) && raw[i] !== "=" && raw[i] !== "/") i++;
    if (i === start) {
      i++;
      continue;
    }
    const name = raw.slice(start, i).toLowerCase();
    while (i < n && isSpace(raw[i])) i++;
    let value = "";
    if (raw[i] === "=") {
      i++;
      while (i < n && isSpace(raw[i])) i++;
      const quote = raw[i];
      if (quote === '"' || quote === "'") {
        const close = raw.indexOf(quote, i + 1);
        value = raw.slice(i + 1, close === -1 ? n : close);
        i = close === -1 ? n : close + 1;
      } else {
        const vs = i;
        while (i < n && !isSpace(raw[i])) i++;
        value = raw.slice(vs, i);
      }
    }
    if (!Object.hasOwn(attrs, name)) attrs[name] = decodeHtmlEntities(value);
  }
  return attrs;
}

/** Index of the `>` that ends the tag starting at `from`, skipping quoted attribute values. */
function tagEnd(xml: string, from: number): number {
  let i = from;
  while (i < xml.length) {
    const ch = xml[i];
    if (ch === ">") return i;
    if (ch === '"' || ch === "'") {
      const close = xml.indexOf(ch, i + 1);
      if (close === -1) return -1;
      i = close + 1;
    } else i++;
  }
  return -1;
}

const MAX_DEPTH = 64;

function parseXml(xml: string): XmlElement {
  const root: XmlElement = { tag: "#root", attrs: {}, children: [], text: [] };
  const stack: XmlElement[] = [root];
  const top = () => stack[stack.length - 1] as XmlElement;
  const n = xml.length;
  let i = 0;
  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      top().text.push(decodeHtmlEntities(xml.slice(i)));
      break;
    }
    if (lt > i) top().text.push(decodeHtmlEntities(xml.slice(i, lt)));
    i = lt;
    if (xml.startsWith("<![CDATA[", i)) {
      const end = xml.indexOf("]]>", i + 9);
      top().text.push(xml.slice(i + 9, end === -1 ? n : end));
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (xml.startsWith("<!--", i)) {
      const end = xml.indexOf("-->", i + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    const next = xml[i + 1];
    if (next === "?" || next === "!") {
      const end = tagEnd(xml, i + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }
    const end = tagEnd(xml, i + 1);
    if (end === -1) break;
    const inner = xml.slice(i + 1, end);
    i = end + 1;
    if (inner.startsWith("/")) {
      const tag = inner.slice(1).trim().toLowerCase();
      for (let s = stack.length - 1; s > 0; s--) {
        if ((stack[s] as XmlElement).tag === tag) {
          stack.length = s;
          break;
        }
      }
      continue;
    }
    let j = 0;
    while (j < inner.length && !isSpace(inner[j]) && inner[j] !== "/") j++;
    const tag = inner.slice(0, j).toLowerCase();
    if (tag === "") continue;
    const selfClosing = inner.endsWith("/");
    const el: XmlElement = {
      tag,
      attrs: parseAttrs(inner.slice(j, selfClosing ? -1 : undefined)),
      children: [],
      text: [],
    };
    top().children.push(el);
    if (!selfClosing && stack.length < MAX_DEPTH) stack.push(el);
  }
  return root;
}

function child(el: XmlElement, tag: string): XmlElement | undefined {
  return el.children.find((c) => c.tag === tag);
}

function textOf(el: XmlElement | undefined): string {
  return el ? el.text.join("") : "";
}

function cleanText(el: XmlElement | undefined): string {
  return textOf(el).replace(/\s+/g, " ").trim();
}

function decodeBase64(raw: string): Uint8Array {
  const compact = raw.replace(/\s+/g, "");
  if (compact === "") return new Uint8Array(0);
  return new Uint8Array(Buffer.from(compact, "base64"));
}

function parseResource(el: XmlElement): EnexResource | null {
  const data = decodeBase64(textOf(child(el, "data")));
  if (data.length === 0) return null;
  const mime = textOf(child(el, "mime")).trim().toLowerCase() || "application/octet-stream";
  const attrs = child(el, "resource-attributes");
  const fileName = attrs ? cleanText(child(attrs, "file-name")) : "";
  return { data, md5: md5Hex(data).toLowerCase(), mime, fileName: fileName || null };
}

function parseNote(el: XmlElement): EnexNote {
  const note: EnexNote = {
    title: cleanText(child(el, "title")),
    content: textOf(child(el, "content")),
    tags: [],
    resources: [],
  };
  const created = parseEnexTimestamp(textOf(child(el, "created")));
  const updated = parseEnexTimestamp(textOf(child(el, "updated")));
  if (created !== undefined) note.createdAt = created;
  if (updated !== undefined) note.updatedAt = updated;
  const attrs = child(el, "note-attributes");
  if (attrs) {
    const author = cleanText(child(attrs, "author"));
    const sourceUrl = cleanText(child(attrs, "source-url"));
    if (author) note.author = author;
    if (sourceUrl) note.sourceUrl = sourceUrl;
  }
  for (const c of el.children) {
    if (c.tag === "tag") {
      const tag = cleanText(c);
      if (tag) note.tags.push(tag);
    } else if (c.tag === "resource") {
      const resource = parseResource(c);
      if (resource) note.resources.push(resource);
    }
  }
  return note;
}

/** Every <note> in an .enex file's <en-export>, in file order. */
export function parseEnex(xml: string): EnexNote[] {
  const notes: EnexNote[] = [];
  for (const exp of parseXml(xml).children) {
    if (exp.tag !== "en-export") continue;
    for (const c of exp.children) if (c.tag === "note") notes.push(parseNote(c));
  }
  return notes;
}

// --- Planning -----------------------------------------------------------------------------------

function escapeLabel(text: string): string {
  return text.replace(/\s+/g, " ").replace(/[[\]]/g, (c) => `\\${c}`);
}

/** `{ mime, base64 }` for a `data:<mime>;base64,<payload>` URI, else null. */
function parseDataUri(src: string): { mime: string; payload: string } | null {
  const url = src.trim();
  if (url.slice(0, 5).toLowerCase() !== "data:") return null;
  const comma = url.indexOf(",");
  if (comma === -1 || comma === url.length - 1) return null;
  const header = url.slice(5, comma);
  const semi = header.indexOf(";");
  if (semi <= 0 || header.slice(semi).toLowerCase() !== ";base64") return null;
  const mime = header.slice(0, semi).trim().toLowerCase();
  if (mime === "" || mime.includes(",")) return null;
  return { mime, payload: url.slice(comma + 1) };
}

function stripLeadingTitle(markdown: string, title: string): string {
  const newline = markdown.indexOf("\n");
  const firstLine = newline === -1 ? markdown : markdown.slice(0, newline);
  if (!firstLine.startsWith("# ") || firstLine.slice(2).trim() !== title) return markdown;
  return newline === -1 ? "" : markdown.slice(newline + 1).replace(/^(?:[ \t]*\n)+/, "");
}

/** Plans notes and files from an Evernote export read by `readEvernoteExport`. */
export function planEvernoteImport(input: Map<string, Uint8Array>): ImportPlan {
  const files = new Map<string, Uint8Array>();
  for (const [path, data] of input) files.set(path.normalize("NFC"), data);
  const paths = [...files.keys()].sort();

  const notes: PlannedNote[] = [];
  const uploads = new Map<string, PlannedFile>();
  const skipped: SkippedEntry[] = [];
  const usedIds = new Set<string>();

  const registerFile = (name: string, bytes: Uint8Array, mime?: string) => {
    const fileName = name || `attachment.${extensionForMime(mime ?? "")}`;
    const key = fileKey("evernote", fileName, bytes);
    const contentType = contentTypeFor(fileName, mime);
    if (!uploads.has(key)) uploads.set(key, { key, data: bytes, contentType });
    return { key, fileName, contentType };
  };

  for (const path of paths) {
    if (!/\.enex$/i.test(path)) {
      skipped.push({ path, reason: "not an Evernote export (.enex)" });
      continue;
    }
    const notebook = path.replace(/\.enex$/i, "");
    const notebookPath = notebook === "" ? null : notebook;
    const parsed = parseEnex(decodeUtf8(files.get(path) as Uint8Array));
    if (parsed.length === 0) {
      skipped.push({ path, reason: "no notes found in export" });
      continue;
    }

    for (const note of parsed) {
      const title = note.title || "Untitled";
      const resources = new Map<string, EnexResource>();
      for (const res of note.resources) {
        const md5 = res.md5.toLowerCase();
        if (!resources.has(md5)) resources.set(md5, res);
      }
      const referenced = new Set<string>();

      let content = htmlToMarkdown(note.content, {
        onElement: (el) => {
          if (el.tag === "en-media") {
            const hash = el.attrs.hash?.toLowerCase() ?? "";
            const res = resources.get(hash);
            if (!res) {
              const what = el.attrs.alt?.trim() || el.attrs.type?.trim() || "file";
              return `[Missing attachment: ${escapeLabel(what)}]`;
            }
            referenced.add(hash);
            const mime =
              res.mime !== "application/octet-stream" ? res.mime : el.attrs.type || res.mime;
            const file = registerFile(res.fileName ?? "", res.data, mime);
            const label = escapeLabel(el.attrs.alt?.trim() || file.fileName);
            return file.contentType.startsWith("image/")
              ? `![${label}](/files/${file.key})`
              : `[${label}](/files/${file.key})`;
          }
          if (el.tag === "en-crypt") {
            return { markdown: "[Encrypted Evernote content]", skipChildren: true };
          }
          // <en-todo> uses the converter's own handling, which knows whether it sits in a list
          // item (and then leaves the "- " to the item) or stands alone in a <div>.
          return null;
        },
        onImage: (attrs) => {
          const uri = parseDataUri(attrs.src);
          if (!uri) return null;
          const bytes = decodeBase64(uri.payload);
          if (bytes.length === 0) return null;
          const file = registerFile("", bytes, uri.mime);
          return `![${escapeLabel(attrs.alt || file.fileName)}](/files/${file.key})`;
        },
      }).trim();
      content = stripLeadingTitle(content, title).trim();

      const sections: string[] = [];
      if (content) sections.push(content);

      const extra: string[] = [];
      for (const [md5, res] of resources) {
        if (referenced.has(md5)) continue;
        const file = registerFile(res.fileName ?? "", res.data, res.mime);
        const label = escapeLabel(file.fileName);
        extra.push(
          file.contentType.startsWith("image/")
            ? `![${label}](/files/${file.key})`
            : `- [${label}](/files/${file.key})`,
        );
      }
      if (extra.length > 0) {
        const allLinks = extra.every((line) => line.startsWith("- "));
        sections.push(`## Attachments\n\n${extra.join(allLinks ? "\n" : "\n\n")}`);
      }

      const meta: string[] = [];
      if (note.tags.length > 0) meta.push(`Tags: ${note.tags.join(", ")}`);
      if (note.sourceUrl) meta.push(`Source: ${note.sourceUrl}`);
      if (meta.length > 0) sections.push(meta.join("\n"));

      const body =
        sections.length > 0 ? `# ${title}\n\n${sections.join("\n\n")}\n` : `# ${title}\n`;

      const baseKey = `${path}\0${note.title}\0${note.createdAt ?? ""}\0${sha256Hex(note.content).slice(0, 16)}`;
      let id = stableUuid("evernote", baseKey);
      for (let n = 2; usedIds.has(id); n++) id = stableUuid("evernote", `${baseKey}\0${n}`);
      usedIds.add(id);

      notes.push({
        id,
        body,
        path: notebookPath,
        sourceRef: id,
        ...(note.createdAt !== undefined ? { createdAt: note.createdAt } : {}),
        ...(note.updatedAt !== undefined ? { updatedAt: note.updatedAt } : {}),
      });
    }
  }

  return { notes, files: [...uploads.values()], skipped };
}
