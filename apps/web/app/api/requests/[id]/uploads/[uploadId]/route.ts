import { handlePublicFileRequestCommit } from '@/src/api/handler';

export const runtime = 'nodejs';

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string; uploadId: string }> },
) {
  const { id, uploadId } = await params;
  return handlePublicFileRequestCommit(id, uploadId);
}
