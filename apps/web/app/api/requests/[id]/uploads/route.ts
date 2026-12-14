import { handlePublicFileRequestUpload } from '@/src/api/handler';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handlePublicFileRequestUpload(id, request);
}
