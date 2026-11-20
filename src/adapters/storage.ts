import { Readable } from "node:stream";
import { DeleteObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { v2 as cloudinary, type UploadApiResponse } from "cloudinary";
import { env } from "../config/env.js";
import { DomainError } from "../core/errors.js";

// StorageProvider adapter (spec §3.9, §11.4): Cloudinary when CLOUDINARY_URL is set, otherwise
// S3-compatible object storage when S3_BUCKET is set, otherwise uploads are off.
//
// Two ways in: upload() takes the file through the API (POST /v1/admin/media/upload, works for
// every provider); getUploadUrl() hands the browser a signed URL to upload directly (S3 only).
export type StoredFile = { key: string; url: string; width?: number; height?: number; sizeBytes: number };

export interface StorageProvider {
  readonly kind: "cloudinary" | "s3" | "none";
  upload(input: { key: string; contentType: string; data: Buffer }): Promise<StoredFile>;
  getUploadUrl(input: { key: string; contentType: string; sizeBytes: number }): Promise<{ url: string; headers: Record<string, string> }>;
  exists(key: string): Promise<boolean>;
  publicUrl(key: string): string;
  delete(key: string): Promise<void>;
}

class S3Storage implements StorageProvider {
  readonly kind = "s3" as const;
  private client: S3Client;

  constructor(private bucket: string) {
    this.client = new S3Client({
      region: env.S3_REGION,
      endpoint: env.S3_ENDPOINT,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      credentials:
        env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY ? { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY } : undefined,
    });
  }

  async upload({ key, contentType, data }: { key: string; contentType: string; data: Buffer }) {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType, Body: data }));
    return { key, url: this.publicUrl(key), sizeBytes: data.length };
  }

  async getUploadUrl({ key, contentType, sizeBytes }: { key: string; contentType: string; sizeBytes: number }) {
    const command = new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType, ContentLength: sizeBytes });
    const url = await getSignedUrl(this.client, command, { expiresIn: 15 * 60 });
    return { url, headers: { "content-type": contentType } };
  }

  async exists(key: string) {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }

  publicUrl(key: string) {
    const base = env.S3_PUBLIC_URL ?? `${env.S3_ENDPOINT ?? `https://${this.bucket}.s3.${env.S3_REGION}.amazonaws.com`}`;
    return `${base.replace(/\/$/, "")}/${key}`;
  }

  async delete(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

// cloudinary://API_KEY:API_SECRET@CLOUD_NAME → its parts
export function parseCloudinaryUrl(url: string) {
  const match = url.match(/^cloudinary:\/\/([^:]+):([^@]+)@([^/?#]+)/);
  if (!match) throw new Error("CLOUDINARY_URL looks like cloudinary://API_KEY:API_SECRET@CLOUD_NAME");
  return { apiKey: decodeURIComponent(match[1]!), apiSecret: decodeURIComponent(match[2]!), cloudName: match[3]! };
}

// Cloudinary keeps images, videos and other files (PDFs count as images there) under separate
// resource types; the media key records which, as "<type>/<public id>".
function resourceTypeFor(contentType: string): "image" | "video" | "raw" {
  if (contentType.startsWith("video/")) return "video";
  if (contentType.startsWith("image/") || contentType === "application/pdf") return "image";
  return "raw";
}

function splitKey(key: string) {
  const slash = key.indexOf("/");
  return { resourceType: key.slice(0, slash) as "image" | "video" | "raw", publicId: key.slice(slash + 1) };
}

class CloudinaryStorage implements StorageProvider {
  readonly kind = "cloudinary" as const;
  private readonly cloudName: string;

  constructor(url: string) {
    const { apiKey, apiSecret, cloudName } = parseCloudinaryUrl(url);
    this.cloudName = cloudName;
    cloudinary.config({ cloud_name: cloudName, api_key: apiKey, api_secret: apiSecret, secure: true });
  }

  async upload({ key, contentType, data }: { key: string; contentType: string; data: Buffer }): Promise<StoredFile> {
    const resourceType = resourceTypeFor(contentType);
    // public id: <folder>/<our key without the extension>; Cloudinary adds the format itself
    const publicId = `${env.CLOUDINARY_FOLDER}/${key}`.replace(/\.[a-z0-9]+$/i, "");
    const result = await new Promise<UploadApiResponse>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { public_id: publicId, resource_type: resourceType, overwrite: false, unique_filename: false },
        (error, response) => (error || !response ? reject(error ?? new Error("no response")) : resolve(response)),
      );
      Readable.from(data).pipe(stream);
    }).catch((err: { message?: string; http_code?: number }) => {
      throw new DomainError("BAD_REQUEST", `Cloudinary refused the file: ${err.message ?? "upload failed"}`);
    });
    return {
      key: `${resourceType}/${result.public_id}`,
      url: result.secure_url,
      width: result.width || undefined,
      height: result.height || undefined,
      sizeBytes: result.bytes ?? data.length,
    };
  }

  async getUploadUrl(): Promise<never> {
    throw new DomainError("BAD_REQUEST", "With Cloudinary, upload through POST /v1/admin/media/upload");
  }

  async exists(key: string) {
    const { resourceType, publicId } = splitKey(key);
    try {
      await cloudinary.api.resource(publicId, { resource_type: resourceType });
      return true;
    } catch {
      return false;
    }
  }

  publicUrl(key: string) {
    const { resourceType, publicId } = splitKey(key);
    return cloudinary.url(publicId, { resource_type: resourceType, secure: true, cloud_name: this.cloudName });
  }

  async delete(key: string) {
    const { resourceType, publicId } = splitKey(key);
    await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
  }
}

class UnconfiguredStorage implements StorageProvider {
  readonly kind = "none" as const;
  private fail(): never {
    throw new DomainError("STORAGE_NOT_CONFIGURED", "Set CLOUDINARY_URL (or S3_BUCKET and credentials) to enable media uploads");
  }
  upload = async () => this.fail();
  getUploadUrl = async () => this.fail();
  exists = async () => this.fail();
  publicUrl = () => this.fail();
  delete = async () => this.fail();
}

function createStorage(): StorageProvider {
  if (env.CLOUDINARY_URL) return new CloudinaryStorage(env.CLOUDINARY_URL);
  if (env.S3_BUCKET) return new S3Storage(env.S3_BUCKET);
  return new UnconfiguredStorage();
}

export const storage: StorageProvider = createStorage();
