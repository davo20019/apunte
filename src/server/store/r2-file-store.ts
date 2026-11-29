import type { FileStore } from "./file-store.js";

// R2 deletes at most 1000 keys per call.
const DELETE_BATCH = 1000;

function prefixFor(userId: string): string {
  return `u/${userId}/`;
}

export class R2FileStore implements FileStore {
  constructor(private readonly bucket: R2Bucket) {}

  async put(
    userId: string,
    key: string,
    body: ReadableStream | ArrayBuffer,
    contentType: string,
  ): Promise<{ size: number; previousSize: number }> {
    const objectKey = prefixFor(userId) + key;
    const previous = await this.bucket.head(objectKey);
    const stored = await this.bucket.put(objectKey, body, {
      httpMetadata: { contentType },
    });
    return { size: stored.size, previousSize: previous?.size ?? 0 };
  }

  async get(
    userId: string,
    key: string,
  ): Promise<{ body: ReadableStream; contentType: string; size: number } | null> {
    const obj = await this.bucket.get(prefixFor(userId) + key);
    if (!obj) return null;
    return {
      body: obj.body,
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
      size: obj.size,
    };
  }

  async delete(userId: string, key: string): Promise<number> {
    const objectKey = prefixFor(userId) + key;
    const existing = await this.bucket.head(objectKey);
    if (!existing) return 0;
    await this.bucket.delete(objectKey);
    return existing.size;
  }

  async list(
    userId: string,
    cursor: string | null,
    limit: number,
  ): Promise<{ keys: string[]; nextCursor: string | null }> {
    const prefix = prefixFor(userId);
    const listed = await this.bucket.list({
      prefix,
      cursor: cursor ?? undefined,
      limit,
    });
    return {
      keys: listed.objects.map((o) => o.key.slice(prefix.length)),
      nextCursor: listed.truncated ? listed.cursor : null,
    };
  }

  async deleteAll(userId: string): Promise<void> {
    const prefix = prefixFor(userId);
    // Always list from the start: each pass removes what it found.
    while (true) {
      const listed = await this.bucket.list({ prefix, limit: DELETE_BATCH });
      if (listed.objects.length === 0) return;
      await this.bucket.delete(listed.objects.map((o) => o.key));
      if (!listed.truncated) return;
    }
  }
}
