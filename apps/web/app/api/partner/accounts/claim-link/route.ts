import { handlePartnerClaimLinkRequest } from '../../../../../src/api/partner';

export const runtime = 'nodejs';

export function POST(request: Request) {
  return handlePartnerClaimLinkRequest(request);
}
