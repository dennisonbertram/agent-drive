import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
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

/** Starts a multipart upload on `key`; the upload id is bound to that exact key by S3. */
export async function createMultipartUpload(key: string) {
  const settings = config();
  const response = await storageClient().send(
    new CreateMultipartUploadCommand({ Bucket: settings.bucket, Key: key }),
  );
  if (!response.UploadId) throw new Error('Storage did not return a multipart upload id.');
  return response.UploadId;
}

export async function presignedUploadPart(key: string, uploadId: string, partNumber: number) {
  const settings = config();
  return getSignedUrl(
    storageClient(),
    new UploadPartCommand({
      Bucket: settings.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
    }),
    { expiresIn: 600 },
  );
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
 * Aborts every unfinished multipart upload on exactly `key` (an abandoned upload keeps its
 * parts billed until aborted). Returns how many were aborted.
 */
export async function abortMultipartUploads(key: string) {
  const settings = config();
  let aborted = 0;
  let keyMarker: string | undefined;
  let uploadIdMarker: string | undefined;
  for (;;) {
    const page = await storageClient().send(
      new ListMultipartUploadsCommand({
        Bucket: settings.bucket,
        Prefix: key,
        ...(keyMarker ? { KeyMarker: keyMarker } : {}),
        ...(uploadIdMarker ? { UploadIdMarker: uploadIdMarker } : {}),
      }),
    );
    for (const upload of page.Uploads ?? []) {
      if (upload.Key !== key || !upload.UploadId) continue;
      await storageClient().send(
        new AbortMultipartUploadCommand({
          Bucket: settings.bucket,
          Key: key,
          UploadId: upload.UploadId,
        }),
      );
      aborted += 1;
    }
    if (!page.IsTruncated) return aborted;
    keyMarker = page.NextKeyMarker;
    uploadIdMarker = page.NextUploadIdMarker;
    if (!keyMarker && !uploadIdMarker) return aborted;
  }
}
