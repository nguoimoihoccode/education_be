import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  HeadBucketCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  createHash,
  createHmac,
  randomUUID,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import JSZip from 'jszip';
import type { AssessmentStoragePort } from '../assessment.ports';
export const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const DOCX_LIMIT = 5 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function storageKey(
  school: string,
  assessment: string,
  asset: string,
  zone: 'staging' | 'sealed',
): string {
  if (![school, assessment, asset].every((v) => uuid.test(v)))
    throw new Error('invalid_object_scope');
  return `assessment/${school}/${assessment}/${zone}/${asset}`;
}
export function detectDocumentMime(b: Buffer): string {
  if (b.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255)
    return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return 'image/png';
  if (
    b.subarray(0, 4).toString() === 'RIFF' &&
    b.subarray(8, 12).toString() === 'WEBP'
  )
    return 'image/webp';
  throw new Error('unsupported_document');
}
@Injectable()
export class AssessmentStorage implements AssessmentStoragePort {
  private client?: S3Client;
  private get localDriver(): boolean {
    return process.env.ASSESSMENT_STORAGE_DRIVER === 'local';
  }
  private localRoot(): string {
    return path.resolve(
      process.env.ASSESSMENT_LOCAL_STORAGE_DIR || '/app/assessment-storage',
    );
  }
  private localPath(key: string): string {
    if (!key || key.startsWith('/') || key.includes('\\'))
      throw new Error('invalid_object_key');
    const parts = key.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..'))
      throw new Error('invalid_object_key');
    const root = this.localRoot();
    const target = path.resolve(root, ...parts);
    if (target !== root && !target.startsWith(root + path.sep))
      throw new Error('invalid_object_key');
    return target;
  }
  private localSecret(): string {
    const secret = process.env.ASSESSMENT_LOCAL_UPLOAD_SECRET;
    if (!secret || secret.length < 32)
      throw new ServiceUnavailableException(
        'assessment_storage_upload_secret_required',
      );
    return secret;
  }
  private signLocalUpload(payload: Record<string, unknown>): string {
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = createHmac('sha256', this.localSecret())
      .update(encoded)
      .digest('base64url');
    return `${encoded}.${signature}`;
  }
  private verifyLocalUpload(token: string) {
    const [encoded, signature, extra] = token.split('.');
    if (!encoded || !signature || extra !== undefined)
      throw new Error('upload_token_invalid');
    const expected = createHmac('sha256', this.localSecret())
      .update(encoded)
      .digest('base64url');
    const actualBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (
      actualBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(actualBuffer, expectedBuffer)
    )
      throw new Error('upload_token_invalid');
    let payload: any;
    try {
      payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      throw new Error('upload_token_invalid');
    }
    if (
      !payload ||
      typeof payload.key !== 'string' ||
      typeof payload.mime !== 'string' ||
      !Number.isSafeInteger(payload.size) ||
      !Number.isSafeInteger(payload.expiresAt)
    )
      throw new Error('upload_token_invalid');
    if (payload.expiresAt <= Date.now())
      throw new Error('upload_token_expired');
    if (
      !payload.key.startsWith('assessment/') ||
      !payload.key.includes('/staging/') ||
      payload.key.includes('..')
    )
      throw new Error('upload_token_invalid');
    return payload as {
      key: string;
      mime: string;
      size: number;
      expiresAt: number;
    };
  }
  private async writeLocal(key: string, bytes: Buffer): Promise<void> {
    const file = this.localPath(key);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temp, bytes, { mode: 0o600 });
    await fs.rename(temp, file);
  }
  async acceptUpload(
    token: string,
    bytes: Buffer,
    mime: string,
    size: number,
  ): Promise<void> {
    if (!this.localDriver)
      throw new ServiceUnavailableException('local_upload_unavailable');
    const payload = this.verifyLocalUpload(token);
    if (bytes.length !== payload.size || size !== payload.size)
      throw new Error('upload_size_mismatch');
    if (mime !== payload.mime) throw new Error('upload_mime_mismatch');
    await this.writeLocal(payload.key, bytes);
  }
  private get bucket(): string {
    const bucket = process.env.ASSESSMENT_S3_BUCKET;
    if (!bucket)
      throw new ServiceUnavailableException(
        'assessment_storage_not_configured',
      );
    return bucket;
  }
  private s3(): S3Client {
    if (this.client) return this.client;
    const endpoint = process.env.ASSESSMENT_S3_ENDPOINT;
    if (!endpoint || new URL(endpoint).protocol !== 'https:')
      throw new ServiceUnavailableException(
        'assessment_storage_https_required',
      );
    if (
      !process.env.ASSESSMENT_S3_ACCESS_KEY_ID ||
      !process.env.ASSESSMENT_S3_SECRET_ACCESS_KEY
    )
      throw new ServiceUnavailableException(
        'assessment_storage_credentials_required',
      );
    this.client = new S3Client({
      endpoint,
      region: process.env.ASSESSMENT_S3_REGION || 'us-east-1',
      forcePathStyle: process.env.ASSESSMENT_S3_FORCE_PATH_STYLE === 'true',
      credentials: {
        accessKeyId: process.env.ASSESSMENT_S3_ACCESS_KEY_ID,
        secretAccessKey: process.env.ASSESSMENT_S3_SECRET_ACCESS_KEY,
      },
      maxAttempts: 1,
    });
    return this.client;
  }
  async createUpload(asset: {
    id: string;
    schoolId: string;
    assessmentId: string;
    declaredMime: string;
    byteSize: number;
    stagingKey?: string | null;
  }) {
    const key = storageKey(
      asset.schoolId,
      asset.assessmentId,
      asset.id,
      'staging',
    );
    if (asset.stagingKey !== key) throw new Error('invalid_staging_key');
    const cap =
      asset.declaredMime === DOCX_MIME
        ? DOCX_LIMIT
        : (asset.declaredMime === 'application/pdf' ? 50 : 20) * 1024 * 1024;
    if (
      !Number.isSafeInteger(asset.byteSize) ||
      asset.byteSize < 1 ||
      asset.byteSize > cap
    )
      throw new Error('document_size_invalid');
    if (this.localDriver) {
      const expiresAt = new Date(Date.now() + 900000).toISOString();
      const token = this.signLocalUpload({
        key,
        mime: asset.declaredMime,
        size: asset.byteSize,
        expiresAt: Date.parse(expiresAt),
      });
      return {
        url:
          process.env.ASSESSMENT_LOCAL_UPLOAD_URL ||
          '/api/assessments/local-uploads',
        fields: { token },
        expiresAt,
      };
    }
    const post = await createPresignedPost(this.s3(), {
      Bucket: this.bucket,
      Key: key,
      Expires: 900,
      Fields: { 'Content-Type': asset.declaredMime },
      Conditions: [
        ['eq', '$Content-Type', asset.declaredMime],
        ['content-length-range', asset.byteSize, asset.byteSize],
      ],
    });
    return { ...post, expiresAt: new Date(Date.now() + 900000).toISOString() };
  }
  async access(asset: { sealedKey: string; verifiedMime?: string | null }) {
    if (
      !asset.sealedKey.startsWith('assessment/') ||
      asset.sealedKey.includes('..') ||
      asset.sealedKey.includes('/staging/')
    )
      throw new Error('invalid_sealed_key');
    if (this.localDriver)
      return {
        url: '',
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      };
    const url = await getSignedUrl(
      this.s3(),
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: asset.sealedKey,
        ResponseCacheControl: 'private, no-store',
        ResponseContentType: asset.verifiedMime || 'application/octet-stream',
      }),
      { expiresIn: 300 },
    );
    return { url, expiresAt: new Date(Date.now() + 300000).toISOString() };
  }
  async read(key: string, limit = 50 * 1024 * 1024): Promise<Buffer> {
    if (this.localDriver) {
      const file = this.localPath(key);
      const stat = await fs.stat(file).catch(() => {
        throw new Error('document_not_found');
      });
      if (stat.size > limit) throw new Error('document_size_invalid');
      const bytes = await fs.readFile(file);
      if (bytes.length > limit) throw new Error('document_size_invalid');
      return bytes;
    }
    const response = await this.s3().send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!response.Body || (response.ContentLength || 0) > limit)
      throw new Error('document_size_invalid');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const part of response.Body as AsyncIterable<Uint8Array>) {
      size += part.byteLength;
      if (size > limit) throw new Error('document_size_invalid');
      chunks.push(Buffer.from(part));
    }
    return Buffer.concat(chunks);
  }
  /**
   * Delete one object. Missing objects are ignored so a retention sweep can be
   * retried safely after a partial run.
   */
  async delete(key: string): Promise<void> {
    if (
      !key ||
      key.startsWith('/') ||
      key.includes('\\') ||
      key.split('/').some((part) => !part || part === '.' || part === '..')
    )
      throw new Error('invalid_object_key');
    if (this.localDriver) {
      const file = this.localPath(key);
      try {
        await fs.unlink(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      return;
    }
    await this.s3().send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }
  async put(key: string, bytes: Buffer, mime: string): Promise<string | null> {
    if (this.localDriver) {
      await this.writeLocal(key, bytes);
      return null;
    }
    const response = await this.s3().send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentType: mime,
        CacheControl: 'private, no-store',
        ChecksumSHA256: createHash('sha256').update(bytes).digest('base64'),
      }),
    );
    return response.VersionId || null;
  }
  async seal(asset: {
    id: string;
    schoolId: string;
    assessmentId: string;
    stagingKey: string;
    byteSize: number;
    declaredMime: string;
    purpose?: string;
  }) {
    if (
      asset.stagingKey !==
      storageKey(asset.schoolId, asset.assessmentId, asset.id, 'staging')
    )
      throw new Error('invalid_staging_key');
    const bytes = await this.read(asset.stagingKey, asset.byteSize);
    if (bytes.length !== asset.byteSize)
      throw new Error('document_size_mismatch');
    let verifiedMime: string;
    if (asset.declaredMime === DOCX_MIME && asset.purpose === 'marking_guide') {
      if (bytes.length > DOCX_LIMIT) throw new Error('document_size_invalid');
      const zip = await JSZip.loadAsync(bytes).catch(() => null);
      if (!zip?.file('[Content_Types].xml') || !zip.file('word/document.xml'))
        throw new Error('unsupported_document');
      verifiedMime = DOCX_MIME;
    } else {
      verifiedMime = detectDocumentMime(bytes);
    }
    if (verifiedMime !== asset.declaredMime)
      throw new Error('document_mime_mismatch');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const sealedKey = `${storageKey(asset.schoolId, asset.assessmentId, asset.id, 'sealed')}/${sha256}`;
    const storageVersionId = await this.put(sealedKey, bytes, verifiedMime);
    return { sha256, sealedKey, storageVersionId, verifiedMime };
  }
  async ready(): Promise<void> {
    const key = `assessment/readiness/${randomUUID()}`;
    const bytes = randomBytes(32);
    if (this.localDriver) {
      const file = this.localPath(key);
      try {
        await this.writeLocal(key, bytes);
        const back = await fs.readFile(file);
        if (!back.equals(bytes)) throw new Error('canary_invalid');
      } catch {
        throw new Error('storage_unreachable');
      } finally {
        await fs.unlink(file).catch(() => undefined);
      }
      return;
    }
    let attemptedWrite = false;
    let version: string | undefined;
    try {
      const client = this.s3();
      const bucket = this.bucket;
      await client.send(new HeadBucketCommand({ Bucket: bucket }), {
        abortSignal: AbortSignal.timeout(10000),
      });
      try {
        attemptedWrite = true;
        const result = await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: bytes,
            ContentType: 'application/octet-stream',
            CacheControl: 'private, no-store',
          }),
          { abortSignal: AbortSignal.timeout(10000) },
        );
        version = result.VersionId;
        const response = await client.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: key,
            VersionId: version,
          }),
          { abortSignal: AbortSignal.timeout(10000) },
        );
        if (
          !response.Body ||
          (response.ContentLength !== undefined &&
            response.ContentLength !== bytes.length)
        )
          throw new Error('canary_invalid');
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
          size += chunk.byteLength;
          if (size > bytes.length) throw new Error('canary_invalid');
          chunks.push(Buffer.from(chunk));
        }
        if (!Buffer.concat(chunks).equals(bytes))
          throw new Error('canary_invalid');
      } finally {
        if (attemptedWrite)
          await client.send(
            new DeleteObjectCommand({
              Bucket: bucket,
              Key: key,
              VersionId: version,
            }),
            { abortSignal: AbortSignal.timeout(10000) },
          );
      }
    } catch {
      throw new Error('storage_unreachable');
    }
  }
}
