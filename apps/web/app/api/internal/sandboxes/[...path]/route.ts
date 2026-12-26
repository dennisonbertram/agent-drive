import { handleInternalSandboxRequest } from '@/src/api/sandboxes/internal';

export const runtime = 'nodejs';

export function GET(request: Request) {
  return handleInternalSandboxRequest(request);
}

export function POST(request: Request) {
  return handleInternalSandboxRequest(request);
}
