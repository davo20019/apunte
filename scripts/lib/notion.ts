import { readExportSource } from "./import-common";

export type { PlannedFile, PlannedNote } from "../../src/shared/import/notion";
export { planImport } from "../../src/shared/import/notion";

/** Reads a Notion export (a .zip or an unpacked folder) into relative path -> bytes. */
export function readExport(zipOrDir: string): Promise<Map<string, Uint8Array>> {
  return readExportSource(zipOrDir, { unpackInnerZips: true });
}
