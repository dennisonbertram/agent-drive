import { handlePartnerUsageRequest } from '../../../../src/api/partner';

export const runtime = 'nodejs';

export function GET(request: Request) {
  return handlePartnerUsageRequest(request);
}
