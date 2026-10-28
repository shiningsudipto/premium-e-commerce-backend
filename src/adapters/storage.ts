import { DeleteObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "../config/env.js";
import { DomainError } from "../core/errors.js";

// StorageProvider adapter (spec §3.9, §11.4): S3-compatible object storage.
export interface StorageProvider {
  getUploadUrl(input: { key: string; contentType: string; sizeBytes: number }): Promise<{ url: string; headers: Record<string, string> }>;
  exists(key: string): Promise<boolean>;
  publicUrl(key: string): string;
  delete(key: string): Promise<void>;
}

class S3Storage implements StorageProvider {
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

class UnconfiguredStorage implements StorageProvider {
  private fail(): never {
    throw new DomainError("STORAGE_NOT_CONFIGURED", "Set S3_BUCKET (and credentials) to enable media uploads");
  }
  getUploadUrl = async () => this.fail();
  exists = async () => this.fail();
  publicUrl = () => this.fail();
  delete = async () => this.fail();
}

export const storage: StorageProvider = env.S3_BUCKET ? new S3Storage(env.S3_BUCKET) : new UnconfiguredStorage();
