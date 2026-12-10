import { handleMcpRequest } from '@/src/api/remote-mcp';

export const runtime = 'nodejs';
// recent waitSeconds may hold a request up to 30 seconds.
export const maxDuration = 60;

export function POST(request: Request) {
  return handleMcpRequest(request);
}

export function GET(request: Request) {
  return handleMcpRequest(request);
}

export function DELETE(request: Request) {
  return handleMcpRequest(request);
}

export function OPTIONS(request: Request) {
  return handleMcpRequest(request);
}
