import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

let client: S3Client | undefined;

function config() {
  const production = process.env.NODE_ENV === 'production';
  const endpoint = process.env.S3_ENDPOINT ?? (production ? undefined : 'http://127.0.0.1:9000');
  const bucket = process.env.S3_BUCKET ?? (production ? undefined : 'agent-drive-local');
  const region = process.env.S3_REGION ?? (production ? undefined : 'us-east-1');
  if (!bucket || !region || (production && endpoint && !endpoint.startsWith('https://'))) {
    throw new Error('A secure S3 bucket and region are required.');
  }
  return {
    endpoint,
    bucket,
    region,
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? (production ? undefined : 'agent_drive_local'),
    secretAccessKey:
      process.env.S3_SECRET_ACCESS_KEY ?? (production ? undefined : 'agent_drive_local_secret'),
  };
}

export function storageClient() {
  if (!client) {
    const settings = config();
    client = new S3Client({
      region: settings.region,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      ...(settings.endpoint ? { endpoint: settings.endpoint, forcePathStyle: true } : {}),
      ...(settings.accessKeyId && settings.secretAccessKey
        ? {
            credentials: {
              accessKeyId: settings.accessKeyId,
              secretAccessKey: settings.secretAccessKey,
            },
          }
        : {}),
    });
  }
  return client;
}

export function storageBucket() {
  return config().bucket;
}

export async function presignedUpload(key: string, size: number) {
  const settings = config();
  return getSignedUrl(
    storageClient(),
    new PutObjectCommand({ Bucket: settings.bucket, Key: key, ContentLength: size }),
    { expiresIn: 600 },
  );
}

export async function presignedDownload(key: string, expiresIn = 600) {
  const settings = config();
  return getSignedUrl(
    storageClient(),
    new GetObjectCommand({ Bucket: settings.bucket, Key: key }),
    {
      expiresIn,
    },
  );
}

export async function presignedRangeDownload(key: string, range: string) {
  if (!/^bytes=(?:0|[1-9]\d*)-(?:0|[1-9]\d*)$/u.test(range))
    throw new TypeError('A single closed byte range is required.');
  const settings = config();
  return getSignedUrl(
    storageClient(),
    new GetObjectCommand({ Bucket: settings.bucket, Key: key, Range: range }),
    {
      expiresIn: 60,
      signableHeaders: new Set(['range']),
    },
  );
}

export async function objectInfo(key: string) {
  const settings = config();
  const response = await storageClient().send(
    new HeadObjectCommand({ Bucket: settings.bucket, Key: key }),
  );
  return { size: response.ContentLength ?? 0, etag: response.ETag };
}

export async function copyObject(source: string, target: string, etag?: string) {
  const settings = config();
  await storageClient().send(
    new CopyObjectCommand({
      Bucket: settings.bucket,
      CopySource: `${settings.bucket}/${source.split('/').map(encodeURIComponent).join('/')}`,
      ...(etag ? { CopySourceIfMatch: etag } : {}),
      Key: target,
    }),
  );
}

export async function putObject(key: string, body: Uint8Array) {
  const settings = config();
  await storageClient().send(
    new PutObjectCommand({ Bucket: settings.bucket, Key: key, Body: body }),
  );
}

export async function deleteObject(key: string) {
  const settings = config();
  await storageClient().send(new DeleteObjectCommand({ Bucket: settings.bucket, Key: key }));
}

type MultipartUpload = { key: string; uploadId: string; initiated: number };

/** Every unfinished multipart upload whose key starts with `prefix` (all pages). */
async function listMultipartUploads(prefix: string, store: S3Client = storageClient()) {
  const uploads: MultipartUpload[] = [];
  let keyMarker: string | undefined;
  let uploadIdMarker: string | undefined;
  for (;;) {
    const page = await store.send(
      new ListMultipartUploadsCommand({
        Bucket: config().bucket,
        Prefix: prefix,
        ...(keyMarker ? { KeyMarker: keyMarker } : {}),
        ...(uploadIdMarker ? { UploadIdMarker: uploadIdMarker } : {}),
      }),
    );
    for (const upload of page?.Uploads ?? [])
      if (upload.Key && upload.UploadId)
        uploads.push({
          key: upload.Key,
          uploadId: upload.UploadId,
          initiated: upload.Initiated ? new Date(upload.Initiated).getTime() : 0,
        });
    keyMarker = page?.NextKeyMarker;
    uploadIdMarker = page?.NextUploadIdMarker;
    if (!page?.IsTruncated || (!keyMarker && !uploadIdMarker)) return uploads;
  }
}

/** The oldest unfinished upload on exactly `key` (ties by id), which every caller agrees on. */
function canonical(uploads: MultipartUpload[], key: string) {
  return uploads
    .filter((upload) => upload.key === key)
    .sort((a, b) => a.initiated - b.initiated || (a.uploadId < b.uploadId ? -1 : 1))[0];
}

/** The multipart upload that belongs to `key`, if one has been started. */
export async function currentMultipartUpload(key: string) {
  return canonical(await listMultipartUploads(key), key)?.uploadId;
}

/**
 * Idempotently starts the one multipart upload for `key`: an existing upload is reused, so a
 * retry after a lost response never strands a second one. If two starts race, both pick the
 * oldest upload and abort the other.
 */
export async function startMultipartUpload(key: string) {
  const existing = await currentMultipartUpload(key);
  if (existing) return existing;
  const settings = config();
  const created = await storageClient().send(
    new CreateMultipartUploadCommand({ Bucket: settings.bucket, Key: key }),
  );
  if (!created.UploadId) throw new Error('Storage did not return a multipart upload id.');
  const uploads = (await listMultipartUploads(key)).filter((upload) => upload.key === key);
  const winner = canonical(uploads, key)?.uploadId ?? created.UploadId;
  for (const upload of uploads)
    if (upload.uploadId !== winner)
      await storageClient()
        .send(
          new AbortMultipartUploadCommand({
            Bucket: settings.bucket,
            Key: key,
            UploadId: upload.uploadId,
          }),
        )
        .catch(() => undefined);
  return winner;
}

/** Presigns one part with its exact length signed in, so storage refuses any other size. */
export async function presignedUploadPart(
  key: string,
  uploadId: string,
  partNumber: number,
  contentLength: number,
) {
  const settings = config();
  return getSignedUrl(
    storageClient(),
    new UploadPartCommand({
      Bucket: settings.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
      ContentLength: contentLength,
    }),
    { expiresIn: 600, signableHeaders: new Set(['content-length']) },
  );
}

/** The parts storage holds for an upload, in part order. */
export async function listParts(key: string, uploadId: string) {
  const settings = config();
  const parts: { partNumber: number; size: number; etag: string }[] = [];
  let marker: string | undefined;
  for (;;) {
    const page = await storageClient().send(
      new ListPartsCommand({
        Bucket: settings.bucket,
        Key: key,
        UploadId: uploadId,
        ...(marker ? { PartNumberMarker: marker } : {}),
      }),
    );
    for (const part of page.Parts ?? [])
      parts.push({
        partNumber: part.PartNumber ?? 0,
        size: part.Size ?? 0,
        etag: part.ETag ?? '',
      });
    marker = page.NextPartNumberMarker;
    if (!page.IsTruncated || !marker) return parts.sort((a, b) => a.partNumber - b.partNumber);
  }
}

export async function completeMultipartUpload(
  key: string,
  uploadId: string,
  parts: { partNumber: number; etag: string }[],
) {
  const settings = config();
  await storageClient().send(
    new CompleteMultipartUploadCommand({
      Bucket: settings.bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: parts.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })),
      },
    }),
  );
}

/**
 * Aborts unfinished multipart uploads (an abandoned upload keeps its parts billed until aborted):
 * on exactly `key`, or with `under`, every upload whose key starts with it. Returns the count.
 */
export async function abortMultipartUploads(
  key: string,
  options: { under?: boolean; store?: S3Client } = {},
) {
  const store = options.store ?? storageClient();
  let aborted = 0;
  for (const upload of await listMultipartUploads(key, store)) {
    if (!options.under && upload.key !== key) continue;
    await store.send(
      new AbortMultipartUploadCommand({
        Bucket: config().bucket,
        Key: upload.key,
        UploadId: upload.uploadId,
      }),
    );
    aborted += 1;
  }
  return aborted;
}
