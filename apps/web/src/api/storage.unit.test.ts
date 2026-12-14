import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('presigned uploads', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('S3_ENDPOINT', 'https://s3.example.test');
    vi.stubEnv('S3_BUCKET', 'agent-drive-fixture');
    vi.stubEnv('S3_REGION', 'us-east-1');
    vi.stubEnv('S3_ACCESS_KEY_ID', 'fixture-access-key');
    vi.stubEnv('S3_SECRET_ACCESS_KEY', 'fixture-secret-key');
  });

  it('does not include checksum parameters for an empty presigned upload body', async () => {
    const { presignedUpload } = await import('./storage');
    const url = new URL(await presignedUpload('fixture/object', 0));

    expect(
      [...url.searchParams.keys()].filter(
        (key) => key.startsWith('x-amz-checksum-') || key === 'x-amz-sdk-checksum-algorithm',
      ),
    ).toEqual([]);
  });
});

describe('presigned range downloads', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('S3_ENDPOINT', 'https://s3.example.test');
    vi.stubEnv('S3_BUCKET', 'agent-drive-fixture');
    vi.stubEnv('S3_REGION', 'us-east-1');
    vi.stubEnv('S3_ACCESS_KEY_ID', 'fixture-access-key');
    vi.stubEnv('S3_SECRET_ACCESS_KEY', 'fixture-secret-key');
  });

  it('signs the exact Range header into the short-lived download URL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T12:00:00.000Z'));
    try {
      const storage = (await import('./storage')) as typeof import('./storage') & {
        presignedRangeDownload?: (key: string, range: string) => Promise<string>;
      };
      expect(storage.presignedRangeDownload).toBeTypeOf('function');
      if (!storage.presignedRangeDownload) return;

      const firstRange = 'bytes=25-104';
      const secondRange = 'bytes=125-204';
      const first = new URL(await storage.presignedRangeDownload('fixture/object', firstRange));
      const second = new URL(await storage.presignedRangeDownload('fixture/object', secondRange));

      expect(first.searchParams.get('X-Amz-Expires')).toBe('60');
      expect(first.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toContain('range');
      expect(second.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toContain('range');
      expect(first.searchParams.get('X-Amz-Signature')).not.toBe(
        second.searchParams.get('X-Amz-Signature'),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('multipart uploads', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('S3_ENDPOINT', 'https://s3.example.test');
    vi.stubEnv('S3_BUCKET', 'agent-drive-fixture');
    vi.stubEnv('S3_REGION', 'us-east-1');
    vi.stubEnv('S3_ACCESS_KEY_ID', 'fixture-access-key');
    vi.stubEnv('S3_SECRET_ACCESS_KEY', 'fixture-secret-key');
  });

  it('presigns a path-style UploadPart URL for the exact key, upload, part and length, without checksums', async () => {
    const { presignedUploadPart } = await import('./storage');
    const url = new URL(await presignedUploadPart('staging/a/d/i', 'upload-1', 3, 8388608));
    expect(url.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toContain('content-length');
    expect(url.pathname).toBe('/agent-drive-fixture/staging/a/d/i');
    expect(url.searchParams.get('uploadId')).toBe('upload-1');
    expect(url.searchParams.get('partNumber')).toBe('3');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(
      [...url.searchParams.keys()].filter(
        (key) => key.startsWith('x-amz-checksum-') || key === 'x-amz-sdk-checksum-algorithm',
      ),
    ).toEqual([]);
  });

  it('aborts every unfinished upload on exactly the key, across pages', async () => {
    const storage = await import('./storage');
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    vi.spyOn(storage.storageClient(), 'send').mockImplementation((async (command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name !== 'ListMultipartUploadsCommand') return {};
      if (!command.input.KeyMarker)
        return {
          Uploads: [
            { Key: 'staging/a/d/i', UploadId: 'u1' },
            { Key: 'staging/a/d/i-other', UploadId: 'x' },
          ],
          IsTruncated: true,
          NextKeyMarker: 'staging/a/d/i',
          NextUploadIdMarker: 'u1',
        };
      return { Uploads: [{ Key: 'staging/a/d/i', UploadId: 'u2' }], IsTruncated: false };
    }) as never);
    await expect(storage.abortMultipartUploads('staging/a/d/i')).resolves.toBe(2);
    expect(
      sent
        .filter((call) => call.name === 'AbortMultipartUploadCommand')
        .map((call) => [call.input.Key, call.input.UploadId]),
    ).toEqual([
      ['staging/a/d/i', 'u1'],
      ['staging/a/d/i', 'u2'],
    ]);
    expect(sent[0]?.input).toMatchObject({
      Bucket: 'agent-drive-fixture',
      Prefix: 'staging/a/d/i',
    });
  });

  function fakeStore(uploads: { Key: string; UploadId: string; Initiated: Date }[]) {
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    const send = async (command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      calls.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === 'ListMultipartUploadsCommand')
        return { Uploads: [...uploads] };
      if (command.constructor.name === 'CreateMultipartUploadCommand') {
        // A concurrent start already created an older upload on the same key.
        uploads.push({ Key: 'staging/k', UploadId: 'mine', Initiated: new Date(2000) });
        uploads.push({ Key: 'staging/k', UploadId: 'theirs', Initiated: new Date(1000) });
        return { UploadId: 'mine' };
      }
      return {};
    };
    return { calls, send };
  }

  it('reuses the upload already started on the key instead of creating a second', async () => {
    const storage = await import('./storage');
    const store = fakeStore([{ Key: 'staging/k', UploadId: 'first', Initiated: new Date(1) }]);
    vi.spyOn(storage.storageClient(), 'send').mockImplementation(store.send as never);
    await expect(storage.startMultipartUpload('staging/k')).resolves.toBe('first');
    expect(store.calls.map((call) => call.name)).toEqual(['ListMultipartUploadsCommand']);
  });

  it('converges racing starts on the oldest upload and aborts the other', async () => {
    const storage = await import('./storage');
    const store = fakeStore([]);
    vi.spyOn(storage.storageClient(), 'send').mockImplementation(store.send as never);
    await expect(storage.startMultipartUpload('staging/k')).resolves.toBe('theirs');
    const aborts = store.calls.filter((call) => call.name === 'AbortMultipartUploadCommand');
    expect(aborts.map((call) => call.input.UploadId)).toEqual(['mine']);
  });

  it('aborts every upload under a prefix when asked', async () => {
    const storage = await import('./storage');
    const store = fakeStore([
      { Key: 'staging/a/d/x', UploadId: 'u1', Initiated: new Date(1) },
      { Key: 'staging/a/d/y', UploadId: 'u2', Initiated: new Date(1) },
    ]);
    vi.spyOn(storage.storageClient(), 'send').mockImplementation(store.send as never);
    await expect(storage.abortMultipartUploads('staging/a/d/', { under: true })).resolves.toBe(2);
    await expect(storage.abortMultipartUploads('staging/a/d/')).resolves.toBe(0);
  });
});
