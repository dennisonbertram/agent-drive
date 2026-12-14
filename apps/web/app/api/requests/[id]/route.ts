import { handlePublicFileRequest } from '@/src/api/handler';

export const runtime = 'nodejs';

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handlePublicFileRequest(id);
}
