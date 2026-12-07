import { handlePartnerRevokeRequest } from '../../../../../src/api/partner';

export const runtime = 'nodejs';

export function POST(request: Request) {
  return handlePartnerRevokeRequest(request);
}
