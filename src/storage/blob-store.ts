import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { S3Client } from "bun";
import type { Config } from "../config.ts";
import { deriveKey, hmacHex, safeEqual } from "../crypto/secret-box.ts";

/** Where and how a device sends or fetches a blob's bytes. */
export interface BlobTicket {
  url: string;
  method: "PUT" | "GET";
  headers: Record<string, string>;
}

/** How long upload and download links stay valid. */
const TICKET_SECONDS = 15 * 60;

/**
 * Stores encrypted blobs (plan §8). Bytes never pass through the API when storage can be reached
 * directly: S3 hands out pre-signed URLs. On disk, the server's own blob endpoint takes the bytes,
 * authorised by an HMAC-signed, expiring link rather than the device's session.
 *
 * Keys are opaque paths such as `blobs/<space>/<blob>`; the bytes are already ciphertext.
 */
export interface BlobStore {
  /** A link the device uploads to. */
  uploadTicket(key: string, size: number): Promise<BlobTicket>;
  /** A link the device downloads from. */
  downloadTicket(key: string): Promise<BlobTicket>;
  /** The stored size in bytes, or `null` if nothing is there. */
  size(key: string): Promise<number | null>;
  /** Reads a stored object (for snapshots kept in blob storage). */
  read(key: string): Promise<Uint8Array>;
  /** Writes a stored object directly (for snapshots kept in blob storage). */
  write(key: string, data: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Builds the store the configuration asks for. */
export async function createBlobStore(config: Config): Promise<BlobStore> {
  if (config.env.CILICA_STORAGE === "s3") return new S3BlobStore(config);
  return new DiskBlobStore(
    resolve(config.env.CILICA_STORAGE_DIR),
    config.publicUrl,
    await deriveKey(config.masterKey, "disk-blob-links"),
  );
}

// ---------- S3 ---------- //

/** Blob storage in any S3-compatible service, through `Bun.s3`. */
export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;

  constructor(config: Config) {
    this.client = new S3Client({
      bucket: config.env.S3_BUCKET,
      endpoint: config.env.S3_ENDPOINT,
      region: config.env.S3_REGION,
      accessKeyId: config.env.S3_ACCESS_KEY_ID,
      secretAccessKey: config.env.S3_SECRET_ACCESS_KEY,
    });
  }

  async uploadTicket(key: string, size: number): Promise<BlobTicket> {
    const url = this.client.presign(key, {
      method: "PUT",
      expiresIn: TICKET_SECONDS,
      type: "application/octet-stream",
    });
    return {
      url,
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(size),
      },
    };
  }

  async downloadTicket(key: string): Promise<BlobTicket> {
    return {
      url: this.client.presign(key, {
        method: "GET",
        expiresIn: TICKET_SECONDS,
      }),
      method: "GET",
      headers: {},
    };
  }

  async size(key: string): Promise<number | null> {
    try {
      return (await this.client.stat(key)).size;
    } catch {
      return null;
    }
  }

  async read(key: string): Promise<Uint8Array> {
    return this.client.file(key).bytes();
  }

  async write(key: string, data: Uint8Array): Promise<void> {
    await this.client.write(key, data, { type: "application/octet-stream" });
  }

  async delete(key: string): Promise<void> {
    await this.client.delete(key);
  }
}

// ---------- Disk ---------- //

/**
 * Blob storage on the server's own disk, for self-hosters. Upload and download links point at
 * `/blob-data/<key>` with an expiry and an HMAC, checked by `verifyLink`.
 */
export class DiskBlobStore implements BlobStore {
  constructor(
    private readonly root: string,
    private readonly publicUrl: URL,
    private readonly linkKey: Uint8Array<ArrayBuffer>,
  ) {}

  async uploadTicket(key: string, size: number): Promise<BlobTicket> {
    return {
      url: this.link("PUT", key, size),
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
    };
  }

  async downloadTicket(key: string): Promise<BlobTicket> {
    return { url: this.link("GET", key, 0), method: "GET", headers: {} };
  }

  async size(key: string): Promise<number | null> {
    const file = Bun.file(this.path(key));
    return (await file.exists()) ? file.size : null;
  }

  async read(key: string): Promise<Uint8Array> {
    return Bun.file(this.path(key)).bytes();
  }

  async write(key: string, data: Uint8Array): Promise<void> {
    // Write to a temporary file and move it into place, so a reader never sees half a blob
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${Bun.randomUUIDv7()}.part`;
    await Bun.write(temporary, data);
    await rename(temporary, path);
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }

  /**
   * Checks a link's method, expiry, size limit and signature. Returns the blob key and the most
   * bytes the upload may contain, or `null` if the link isn't valid.
   */
  verifyLink(
    method: string,
    key: string,
    query: URLSearchParams,
  ): { key: string; maxBytes: number } | null {
    const expires = Number(query.get("expires"));
    const maxBytes = Number(query.get("max") ?? 0);
    const signature = query.get("signature") ?? "";
    if (!Number.isFinite(expires) || expires < Date.now() / 1000) return null;
    if (!safeEqual(signature, this.sign(method, key, expires, maxBytes)))
      return null;
    return { key, maxBytes };
  }

  /** Streams an upload to disk, refusing more bytes than the link allows. */
  async receive(
    key: string,
    body: ReadableStream<Uint8Array>,
    maxBytes: number,
  ): Promise<number> {
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${Bun.randomUUIDv7()}.part`;
    const writer = Bun.file(temporary).writer();
    let written = 0;
    try {
      // Copy chunk by chunk, stopping as soon as the size limit is passed
      for await (const chunk of body) {
        written += chunk.byteLength;
        if (written > maxBytes) throw new Error("too large");
        writer.write(chunk);
      }
      await writer.end();
      await rename(temporary, path);
      return written;
    } catch (error) {
      await writer.end();
      await rm(temporary, { force: true });
      throw error;
    }
  }

  /** The file for a key, refusing anything that would escape the storage directory. */
  path(key: string): string {
    if (!/^[a-z0-9/-]+$/.test(key) || key.includes(".."))
      throw new Error("Invalid blob key.");
    return join(this.root, key);
  }

  /** A signed, expiring link to the server's blob endpoint. */
  private link(method: string, key: string, maxBytes: number): string {
    const expires = Math.floor(Date.now() / 1000) + TICKET_SECONDS;
    const url = new URL(`/blob-data/${key}`, this.publicUrl);
    url.searchParams.set("expires", String(expires));
    if (maxBytes) url.searchParams.set("max", String(maxBytes));
    url.searchParams.set(
      "signature",
      this.sign(method, key, expires, maxBytes),
    );
    return url.href;
  }

  /** HMAC over everything the link allows. */
  private sign(
    method: string,
    key: string,
    expires: number,
    maxBytes: number,
  ): string {
    return hmacHex(this.linkKey, `${method}\n${key}\n${expires}\n${maxBytes}`);
  }
}
