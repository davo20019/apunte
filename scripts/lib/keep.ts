import { readExportSource } from "./import-common";

export * from "../../src/shared/import/keep";

/** Reads a Google Takeout .zip or unpacked folder into relative path -> bytes. */
export function readKeepExport(source: string): Promise<Map<string, Uint8Array>> {
  return readExportSource(source, { unpackInnerZips: true });
}
