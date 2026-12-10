import { metadataResponse } from '@/src/api/remote-mcp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  return metadataResponse('resource', request.method);
}

export function OPTIONS(request: Request) {
  return metadataResponse('resource', request.method);
}
