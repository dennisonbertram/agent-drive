// The server-only entry: no config, credential or sealing code, so nothing reads local disk or env.
import {
  AgentDriveApiError,
  AgentDriveClient,
  serveRemoteMcp,
  type FetchLike,
} from '@dennisonbertram/agent-drive/mcp-server';
import { billingOrigin } from '../billing/policy';
import { ApiError } from './errors';
import { handleApiRequest } from './handler';
import {
  authenticateMcp,
  issueRecoveryCode,
  mcpSecret,
  recoveryKitFor,
  unlockWithRecoveryCode,
  protectedResourceMetadata,
  authorizationServerMetadata,
} from './oauth';

// Hosted MCP endpoint (docs/remote-mcp.md). The tools are the package's own, in remote mode, and
// every API call they make is routed in-process through handleApiRequest with the caller's OAuth
// key, so scopes, quotas, billing, rate limits and audit are exactly those of /api/v1.

// No cookies or credentials are ever read here, so any origin may call with a bearer token.
const MCP_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id',
  'Access-Control-Expose-Headers': 'www-authenticate, mcp-session-id, mcp-protocol-version',
  'Access-Control-Max-Age': '600',
};
const METADATA_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'mcp-protocol-version',
};

const notFound = () =>
  new Response('Not found.', { status: 404, headers: { 'Cache-Control': 'no-store' } });

function withHeaders(response: Response, headers: Record<string, string>) {
  const copy = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) copy.headers.set(name, value);
  return copy;
}

export function metadataResponse(kind: 'resource' | 'server', method: string) {
  if (!mcpSecret()) return notFound();
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: METADATA_CORS });
  const origin = billingOrigin();
  return Response.json(
    kind === 'resource' ? protectedResourceMetadata(origin) : authorizationServerMetadata(origin),
    { headers: { ...METADATA_CORS, 'Cache-Control': 'public, max-age=300' } },
  );
}

export async function handleMcpRequest(request: Request): Promise<Response> {
  if (!mcpSecret()) return notFound();
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: MCP_CORS });
  // Stateless server: no SSE stream to open (GET) and no session to end (DELETE).
  if (request.method !== 'POST')
    return new Response('Method not allowed.', {
      status: 405,
      headers: { ...MCP_CORS, Allow: 'POST, OPTIONS' },
    });
  const origin = billingOrigin();
  const caller = await authenticateMcp(request);
  if (!caller)
    return Response.json(
      { error: 'invalid_token', error_description: 'Sign in to Agent Drive to use this server.' },
      {
        status: 401,
        headers: {
          ...MCP_CORS,
          'Cache-Control': 'no-store',
          'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="drive"`,
        },
      },
    );
  const self = new URL(origin).origin;
  // Same-origin API calls stay in-process; storage (presigned URLs) uses the network. Nothing
  // else on this origin is reachable from the tools.
  const fetcher: FetchLike = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== self) return fetch(input, init);
    if (!url.pathname.startsWith('/api/v1/')) throw new TypeError('Unexpected same-origin URL.');
    return handleApiRequest(new Request(url, init));
  };
  const client = new AgentDriveClient({
    apiUrl: `${origin}/api`,
    apiKey: caller.token,
    machine: 'remote-mcp',
    driveKey: (driveId) => (driveId === caller.driveId ? caller.driveKey : undefined),
    fetch: fetcher,
  });
  const response = await serveRemoteMcp(request, client, (driveId) => driveId ?? caller.driveId, {
    unlock: (code) => unlockWithRecoveryCode(caller, code),
    recoveryCode: () => issueRecoveryCode(caller),
    recoveryKit: async () => {
      const kit = await recoveryKitFor(caller).catch((error: unknown) => {
        // The rate limiter throws the API's own error; the tool reports API errors by code.
        if (error instanceof ApiError)
          throw new AgentDriveApiError(error.code, error.status, error.message, {
            retryAfter: error.details.retryAfter,
          });
        throw error;
      });
      if (kit === 'denied')
        throw new AgentDriveApiError(
          'permission_denied',
          403,
          'Only a connection with full access to this drive can export its key.',
        );
      return kit;
    },
  });
  return withHeaders(response, { ...MCP_CORS, 'Cache-Control': 'no-store' });
}
