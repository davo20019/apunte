import { Unzip, UnzipInflate } from "fflate";
import { addEntry, addZip, type ReadState } from "../../shared/import/common";
import { basename } from "../../shared/import/path";

/**
 * The most the in-app importer reads in one go, across all chosen files. Everything is unpacked
 * in memory, so bigger exports go through the command-line importer instead.
 */
export const MAX_IMPORT_BYTES = 500 * 1024 * 1024;

const CHUNK = 1024 * 1024;

function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** Streams a zip a slice at a time, so the archive itself is never held in memory whole. */
async function streamZip(file: Blob, state: ReadState): Promise<number> {
  let failure: unknown = null;
  let count = 0;
  const unzip = new Unzip((entry) => {
    if (entry.name.endsWith("/") || entry.name.endsWith("\\")) return;
    const chunks: Uint8Array[] = [];
    entry.ondata = (err, chunk, final) => {
      if (err) {
        failure = err;
        return;
      }
      chunks.push(chunk);
      if (final) {
        addEntry(state, entry.name, concat(chunks), 0);
        count++;
      }
    };
    entry.start();
  });
  unzip.register(UnzipInflate);
  for (let off = 0; off < file.size; off += CHUNK) {
    const end = Math.min(off + CHUNK, file.size);
    unzip.push(new Uint8Array(await file.slice(off, end).arrayBuffer()), end >= file.size);
    if (failure) throw failure;
  }
  return count;
}

/**
 * Reads one chosen file into relative path -> bytes, the same way the command-line importer reads
 * it: a .zip is unpacked (inner zips too), anything else is one entry under its own name.
 * Throws when a .zip cannot be read.
 */
export async function readExportFile(file: Blob, name: string): Promise<Map<string, Uint8Array>> {
  const state: ReadState = { out: new Map(), unpackInnerZips: true };
  if (!/\.zip$/i.test(name)) {
    state.out.set(basename(name.replace(/\\/g, "/")), new Uint8Array(await file.arrayBuffer()));
    return state.out;
  }
  let count = 0;
  try {
    count = await streamZip(file, state);
  } catch {
    count = 0;
  }
  if (count === 0) {
    // Some zips do not stream (or hold nothing); read the whole thing and let fflate decide.
    const fresh: ReadState = { out: new Map(), unpackInnerZips: true };
    addZip(fresh, "", new Uint8Array(await file.arrayBuffer()), 0); // throws for a non-zip
    return fresh.out;
  }
  return state.out;
}
