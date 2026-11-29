// Every method is scoped to one user: a key only ever names that user's own file.
export interface FileStore {
  // previousSize is 0 if the key is new.
  put(
    userId: string,
    key: string,
    body: ReadableStream | ArrayBuffer,
    contentType: string,
  ): Promise<{ size: number; previousSize: number }>;
  get(
    userId: string,
    key: string,
  ): Promise<{ body: ReadableStream; contentType: string; size: number } | null>;
  // Bytes freed, 0 if missing.
  delete(userId: string, key: string): Promise<number>;
  // Keys come back without the user prefix.
  list(
    userId: string,
    cursor: string | null,
    limit: number,
  ): Promise<{ keys: string[]; nextCursor: string | null }>;
  deleteAll(userId: string): Promise<void>;
}
