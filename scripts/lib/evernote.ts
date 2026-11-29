import { readExportSource } from "./import-common";

export * from "../../src/shared/import/evernote";

/** Reads one .enex, a folder of them, or a .zip into relative path -> bytes. */
export function readEvernoteExport(source: string): Promise<Map<string, Uint8Array>> {
  return readExportSource(source, { unpackInnerZips: true });
}
