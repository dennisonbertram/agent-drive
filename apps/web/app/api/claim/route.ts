import { handleClaimRequest } from '@/src/api/claim';
import { consoleUserId } from '@/src/console/auth';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  return handleClaimRequest(request, await consoleUserId(), 'confirm');
}
