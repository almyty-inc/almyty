import { Injectable, Logger, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { attachmentDisposition } from './media-type';

export interface StorageProvider {
  /**
   * Whether this provider can hand out a URL the browser fetches
   * directly. S3 can; the local filesystem cannot, and a caller that
   * needs a working link has to serve the bytes itself.
   */
  readonly canPresign: boolean;
  upload(key: string, data: Buffer, contentType: string): Promise<string>;
  /** The same for a file already on disk, streamed rather than read whole. */
  uploadFile(key: string, filePath: string, contentType: string): Promise<string>;
  download(key: string): Promise<Buffer>;
  /**
   * The same bytes as a stream.
   *
   * download() reads the whole object into heap, and both download
   * routes then `res.send(buffer)` -- which copies it again. Uploads are
   * capped at 50MB, so three concurrent file downloads exhausted a pod
   * that peaks around 286MB; build artifacts have no cap at all, and an
   * Electron desktop package is 100-200MB, so one of those was an OOM on
   * its own. The comment on the files route claiming it "streams the
   * bytes" was aspirational.
   */
  downloadStream(key: string): Promise<Readable>;
  delete(key: string): Promise<void>;
  /** Why nothing can be written here, or null when it can (only where a probe is cheap). */
  writable?(): Promise<string | null>;
  /** A time-limited link that downloads the object (never renders it), saved as `downloadName`. */
  getSignedUrl(key: string, expiresInSeconds?: number, downloadName?: string): Promise<string>;
}

/**
 * Reject storage keys that contain path-traversal sequences, absolute
 * paths, or NUL bytes. The caller (files.service) builds keys from
 * user-controlled filenames, so an attacker could otherwise escape
 * the uploads directory.
 *
 *   path.join(basePath, '../../etc/passwd')  →  '/etc/passwd'
 *
 * This guard runs before every local-filesystem operation AND before
 * any S3 operation (S3 keys should also be well-formed to avoid
 * weird object names that break bucket tooling).
 */
function assertSafeStorageKey(key: string): void {
  if (!key || typeof key !== 'string') {
    throw new BadRequestException('Invalid storage key');
  }
  if (key.includes('\0')) {
    throw new BadRequestException('Storage key contains NUL byte');
  }
  if (path.isAbsolute(key)) {
    throw new BadRequestException('Storage key must be relative');
  }
  // Reject any `..` segment after normalization. Normalize first to
  // catch `foo/./../../etc/passwd` style tricks.
  const normalized = path.posix.normalize(key);
  if (normalized.startsWith('..') || normalized.includes('/../') || normalized.endsWith('/..')) {
    throw new BadRequestException('Storage key contains path traversal');
  }
}

/** Filesystem errors that mean "this storage cannot be written", not "this request was wrong". */
const UNWRITABLE_CODES = new Set(['EROFS', 'EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'EDQUOT']);

/**
 * A failed local write, as a sentence an operator can act on.
 *
 * The raw error was `ENOENT: no such file or directory, mkdir './uploads/...'`:
 * on a container with a read-only root filesystem and no STORAGE_* settings,
 * storage falls back to ./uploads, and the first write fails there. That
 * reads like a missing file rather than a deployment with nowhere to put
 * one. No path in the message: it reaches build panels and API responses.
 */
export function storageWriteError(err: unknown): Error {
  const code = (err as { code?: string } | null)?.code;
  if (code && UNWRITABLE_CODES.has(code)) {
    return new ServiceUnavailableException(
      `File storage is not writable on this deployment (${code}). Configure object storage (STORAGE_TYPE=s3 with the STORAGE_S3_* settings), or point STORAGE_LOCAL_PATH at a writable volume shared by every API replica.`,
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** `staging`, `/staging/` and `staging/` all mean the folder `staging/`; empty means none. */
export function normalizePrefix(prefix: string | null | undefined): string {
  let trimmed = (prefix ?? '').trim();
  while (trimmed.startsWith('/')) trimmed = trimmed.slice(1);
  while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  if (!trimmed) return '';
  assertSafeStorageKey(trimmed);
  return `${trimmed}/`;
}

/**
 * Local filesystem storage provider (default, no external deps).
 *
 * Every filesystem operation goes through `resolveSafe()`, which:
 *   1. Rejects keys with NUL bytes, absolute paths, or `..` segments.
 *   2. Resolves the final filesystem path and asserts it's inside the
 *      configured basePath (defense-in-depth — any future regression
 *      in assertSafeStorageKey still can't escape the uploads dir).
 */
class LocalStorageProvider implements StorageProvider {
  readonly canPresign = false;
  private readonly basePath: string;
  private readonly baseUrl: string;
  private readonly resolvedBase: string;

  constructor(basePath: string, baseUrl: string) {
    this.basePath = basePath;
    this.baseUrl = baseUrl;
    this.resolvedBase = path.resolve(basePath);
  }

  private resolveSafe(key: string): string {
    assertSafeStorageKey(key);
    const candidate = path.resolve(this.resolvedBase, key);
    // Make absolutely sure the resolved path is inside basePath. The
    // trailing `path.sep` prevents `/basePath` from matching
    // `/basePathDifferent/…`.
    const baseWithSep = this.resolvedBase.endsWith(path.sep)
      ? this.resolvedBase
      : this.resolvedBase + path.sep;
    if (candidate !== this.resolvedBase && !candidate.startsWith(baseWithSep)) {
      throw new BadRequestException('Storage key escapes base path');
    }
    return candidate;
  }

  async upload(key: string, data: Buffer, _contentType: string): Promise<string> {
    const filePath = this.resolveSafe(key);
    try {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(filePath, data);
    } catch (err) {
      throw storageWriteError(err);
    }
    return `${this.baseUrl}/files/${key}`;
  }

  async uploadFile(key: string, filePath: string, _contentType: string): Promise<string> {
    const target = this.resolveSafe(key);
    try {
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.copyFile(filePath, target);
    } catch (err) {
      throw storageWriteError(err);
    }
    return `${this.baseUrl}/files/${key}`;
  }

  /**
   * Whether files can be written here, probed with a real write: a
   * directory on a read-only filesystem looks fine until the first upload.
   */
  async writable(): Promise<string | null> {
    const probe = path.join(this.resolvedBase, `.write-probe-${process.pid}-${Date.now()}`);
    try {
      await fs.promises.mkdir(this.resolvedBase, { recursive: true });
      await fs.promises.writeFile(probe, '');
      await fs.promises.rm(probe, { force: true });
      return null;
    } catch (err) {
      return storageWriteError(err).message;
    }
  }

  async download(key: string): Promise<Buffer> {
    const filePath = this.resolveSafe(key);
    return fs.readFileSync(filePath);
  }

  async downloadStream(key: string): Promise<Readable> {
    return fs.createReadStream(this.resolveSafe(key));
  }

  async delete(key: string): Promise<void> {
    const filePath = this.resolveSafe(key);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }

  /**
   * A local directory has nothing to sign against, and the URL this
   * used to return pointed at `/files/:id/download`, a route that takes
   * a file record's id rather than a storage key. It never resolved.
   * Callers check `canPresign` and serve the bytes themselves.
   */
  async getSignedUrl(key: string, _expiresInSeconds?: number, _downloadName?: string): Promise<string> {
    assertSafeStorageKey(key);
    throw new BadRequestException(
      'This deployment stores files locally, which cannot produce a direct link.',
    );
  }
}

/**
 * S3-compatible storage provider (works with AWS S3, DigitalOcean Spaces, Cloudflare R2, MinIO, etc.)
 */
class S3StorageProvider implements StorageProvider {
  readonly canPresign = true;
  private s3Client: any;
  private bucket: string;
  private prefix: string;
  private cdnUrl: string | null;

  constructor(config: {
    endpoint: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
    cdnUrl?: string;
    prefix?: string;
  }) {
    // Dynamic import to avoid requiring aws-sdk when not used
    this.bucket = config.bucket;
    // One bucket can hold several deployments (staging and production)
    // apart: every object key is placed under this prefix. Keys stored in
    // the database stay unprefixed, so moving a deployment needs no rewrite.
    this.prefix = normalizePrefix(config.prefix);
    this.cdnUrl = config.cdnUrl || null;

    // S3Client initialization is deferred — caller must have @aws-sdk/client-s3 installed
    try {
      const { S3Client } = require('@aws-sdk/client-s3');
      this.s3Client = new S3Client({
        endpoint: config.endpoint,
        region: config.region,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
        forcePathStyle: true,
      });
    } catch {
      throw new Error('S3 storage requires @aws-sdk/client-s3 package. Install it or use local storage.');
    }
  }

  /** Where a storage key lives in the bucket. */
  private objectKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  async upload(key: string, data: Buffer, contentType: string): Promise<string> {
    assertSafeStorageKey(key);
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    await this.s3Client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: this.objectKey(key),
      Body: data,
      ContentType: contentType,
      // So a CDN link to the object downloads it rather than rendering it.
      ContentDisposition: 'attachment',
      ACL: 'private',
    }));
    return this.cdnUrl ? `${this.cdnUrl}/${this.objectKey(key)}` : key;
  }

  async uploadFile(key: string, filePath: string, contentType: string): Promise<string> {
    assertSafeStorageKey(key);
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    const { size } = await fs.promises.stat(filePath);
    await this.s3Client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: this.objectKey(key),
      Body: fs.createReadStream(filePath),
      ContentLength: size,
      ContentType: contentType,
      // So a CDN link to the object downloads it rather than rendering it.
      ContentDisposition: 'attachment',
      ACL: 'private',
    }));
    return this.cdnUrl ? `${this.cdnUrl}/${this.objectKey(key)}` : key;
  }

  async download(key: string): Promise<Buffer> {
    assertSafeStorageKey(key);
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const response = await this.s3Client.send(new GetObjectCommand({
      Bucket: this.bucket,
      Key: this.objectKey(key),
    }));
    const chunks: Buffer[] = [];
    for await (const chunk of response.Body) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async downloadStream(key: string): Promise<Readable> {
    assertSafeStorageKey(key);
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const response = await this.s3Client.send(new GetObjectCommand({
      Bucket: this.bucket,
      Key: this.objectKey(key),
    }));
    // The SDK already hands back a stream; the old path only turned it
    // into a Buffer so the caller could re-send it.
    return response.Body as Readable;
  }

  async delete(key: string): Promise<void> {
    assertSafeStorageKey(key);
    const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
    await this.s3Client.send(new DeleteObjectCommand({
      Bucket: this.bucket,
      Key: this.objectKey(key),
    }));
  }

  /**
   * A presigned GET that always downloads. The object's stored type is
   * whatever the uploader claimed, and a link that let the bucket serve it
   * inline would render an HTML or SVG upload in the browser; the response
   * overrides force `attachment` and `application/octet-stream`.
   */
  async getSignedUrl(key: string, expiresInSeconds = 3600, downloadName?: string): Promise<string> {
    assertSafeStorageKey(key);
    try {
      const { GetObjectCommand } = require('@aws-sdk/client-s3');
      const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
      const command = new GetObjectCommand({
        Bucket: this.bucket,
        Key: this.objectKey(key),
        ResponseContentDisposition: attachmentDisposition(downloadName || path.posix.basename(key)),
        ResponseContentType: 'application/octet-stream',
      });
      return getSignedUrl(this.s3Client, command, { expiresIn: expiresInSeconds });
    } catch {
      // Fallback if presigner not installed
      return this.cdnUrl ? `${this.cdnUrl}/${this.objectKey(key)}` : key;
    }
  }
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private provider: StorageProvider;

  constructor(private readonly configService: ConfigService) {
    this.provider = this.initializeProvider();
  }

  private initializeProvider(): StorageProvider {
    const storageType = this.configService.get('STORAGE_TYPE', 'local');

    if (storageType === 's3') {
      const endpoint = this.configService.get('STORAGE_S3_ENDPOINT');
      const region = this.configService.get('STORAGE_S3_REGION', 'us-east-1');
      const accessKeyId = this.configService.get('STORAGE_S3_ACCESS_KEY');
      const secretAccessKey = this.configService.get('STORAGE_S3_SECRET_KEY');
      const bucket = this.configService.get('STORAGE_S3_BUCKET');
      const cdnUrl = this.configService.get('STORAGE_S3_CDN_URL');
      const prefix = this.configService.get('STORAGE_S3_PREFIX');

      if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
        this.logger.warn('S3 config incomplete, falling back to local storage');
        return this.createLocalProvider();
      }

      this.logger.log(`Using S3-compatible storage: ${endpoint}/${bucket}`);
      return new S3StorageProvider({ endpoint, region, accessKeyId, secretAccessKey, bucket, cdnUrl, prefix });
    }

    return this.createLocalProvider();
  }

  private createLocalProvider(): StorageProvider {
    const basePath = this.configService.get('STORAGE_LOCAL_PATH', './uploads');
    const baseUrl = this.configService.get('API_BASE_URL', 'http://localhost:3000');
    this.logger.log(`Using local file storage: ${basePath}`);
    return new LocalStorageProvider(basePath, baseUrl);
  }

  async upload(key: string, data: Buffer, contentType: string): Promise<string> {
    return this.provider.upload(key, data, contentType);
  }

  /** Store a file already on disk (an upload multer spooled), streamed rather than read whole. */
  async uploadFile(key: string, filePath: string, contentType: string): Promise<string> {
    return this.provider.uploadFile(key, filePath, contentType);
  }

  async downloadStream(key: string): Promise<Readable> {
    return this.provider.downloadStream(key);
  }

  async download(key: string): Promise<Buffer> {
    return this.provider.download(key);
  }

  async delete(key: string): Promise<void> {
    return this.provider.delete(key);
  }

  async getSignedUrl(key: string, expiresInSeconds?: number, downloadName?: string): Promise<string> {
    return this.provider.getSignedUrl(key, expiresInSeconds, downloadName);
  }

  /**
   * Why files cannot be stored here, or null when they can. Asked before a
   * build starts, so a deployment with nowhere to put an artifact says so
   * up front rather than after compiling it. Object storage is taken at its
   * word: a write probe there would be a billed request per page view.
   */
  async writable(): Promise<string | null> {
    return this.provider.writable ? this.provider.writable() : null;
  }

  /** Whether getSignedUrl can produce a link, rather than throwing. */
  get canPresign(): boolean {
    return this.provider.canPresign;
  }
}
