/**
 * minio-client.ts — MinIO S3-compatible upload service for crawler assets.
 *
 * Object key conventions:
 *   Patient images: patients/{patientCode}/{uuid}.jpg
 *   Patient files:  patients/{patientCode}/files/{uuid}-{safeTitle}.{ext}
 *   Test objects:   _test/{name}
 *
 * All functions return the public URL on success and throw on unrecoverable errors.
 * Callers should catch and log — never let a MinIO failure abort the whole migration.
 */

import fs from "fs/promises";
import { Client as MinioClient, type BucketItemStat } from "minio";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";

const SVC = "db-sync/minio";

// ── Singleton ─────────────────────────────────────────────────────────────────

let _client: MinioClient | null = null;

export function getMinioClient(): MinioClient {
  if (_client) return _client;

  const endpoint = config.minio.endpoint.replace(/^https?:\/\//, "");
  const [host, portStr] = endpoint.split(":");
  const port     = portStr ? Number.parseInt(portStr, 10) : 9000;
  const useSSL   = config.minio.endpoint.startsWith("https");

  _client = new MinioClient({
    endPoint:  host,
    port,
    useSSL,
    accessKey: config.minio.accessKey,
    secretKey: config.minio.secretKey(),
  });

  return _client;
}

// ── Bucket setup ──────────────────────────────────────────────────────────────

/** Ensure the configured bucket exists and has a public-read policy. */
export async function ensureBucket(bucket = config.minio.bucket): Promise<void> {
  const client = getMinioClient();
  const exists = await client.bucketExists(bucket);
  if (!exists) {
    await client.makeBucket(bucket);
    logger.info(SVC, `Bucket "${bucket}" created`);
  }
  // Always apply public-read policy — safe to re-run on existing buckets.
  // Without this, GET requests return 403 Access Denied in browser / NocoDB.
  const policy = JSON.stringify({
    Version: "2012-10-17",
    Statement: [{
      Effect:    "Allow",
      Principal: { AWS: ["*"] },
      Action:    ["s3:GetObject"],
      Resource:  [`arn:aws:s3:::${bucket}/*`],
    }],
  });
  await client.setBucketPolicy(bucket, policy);
  logger.info(SVC, `Bucket "${bucket}" public-read policy applied`);
}

// ── Upload helpers ─────────────────────────────────────────────────────────────

/**
 * Upload a local file to MinIO.
 * Returns the public URL: {MINIO_PUBLIC_BASE}/{objectKey}
 */
export async function uploadFile(
  localPath: string,
  objectKey: string,
  contentType = "application/octet-stream",
  bucket = config.minio.bucket,
): Promise<string> {
  const client = getMinioClient();
  await client.fPutObject(bucket, objectKey, localPath, { "Content-Type": contentType });
  const url = `${config.minio.publicBase}/${objectKey}`;
  logger.info(SVC, `Uploaded ${objectKey} → ${url}`);
  return url;
}

/**
 * Upload an in-memory Buffer to MinIO.
 * Returns the public URL.
 */
export async function uploadBuffer(
  buffer: Buffer,
  objectKey: string,
  contentType = "application/octet-stream",
  bucket = config.minio.bucket,
): Promise<string> {
  const client = getMinioClient();
  await client.putObject(bucket, objectKey, buffer, buffer.length, { "Content-Type": contentType });
  const url = `${config.minio.publicBase}/${objectKey}`;
  logger.info(SVC, `Uploaded buffer ${objectKey} (${buffer.length} bytes) → ${url}`);
  return url;
}

/** Delete an object from MinIO. Silently ignores "not found" errors. */
export async function deleteObject(
  objectKey: string,
  bucket = config.minio.bucket,
): Promise<void> {
  try {
    const client = getMinioClient();
    await client.removeObject(bucket, objectKey);
    logger.info(SVC, `Deleted ${objectKey}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("NoSuchKey") && !msg.includes("does not exist")) {
      logger.warn(SVC, `deleteObject(${objectKey}) failed: ${msg}`);
    }
  }
}

/** Check whether an object exists in MinIO. */
export async function objectExists(
  objectKey: string,
  bucket = config.minio.bucket,
): Promise<boolean> {
  try {
    const client = getMinioClient();
    await client.statObject(bucket, objectKey);
    return true;
  } catch {
    return false;
  }
}

// ── Content-type helpers ───────────────────────────────────────────────────────

const CONTENT_TYPES: Record<string, string> = {
  jpg:  "image/jpeg",
  jpeg: "image/jpeg",
  png:  "image/png",
  gif:  "image/gif",
  webp: "image/webp",
  pdf:  "application/pdf",
  doc:  "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls:  "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  txt:  "text/plain",
};

export function contentTypeForExt(ext: string): string {
  return CONTENT_TYPES[ext.toLowerCase().replace(/^\./, "")] ?? "application/octet-stream";
}

/** Build a safe object key component from a filename title (no path traversal). */
export function safeObjectKeyPart(raw: string, maxLen = 60): string {
  return raw
    .replace(/[^\w\u00C0-\u024F\u1E00-\u1EFF\s-]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, maxLen);
}
