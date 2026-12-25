import { ApiError } from '../api/errors';
import { billingOrigin } from '../billing/policy';
import { FlyMachinesProvider } from './fly-provider';
import type { SandboxProvider } from './provider';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new ApiError('internal_error', 'Sandboxes are not configured.', 503);
  return value;
}

export function sandboxProvider(): SandboxProvider {
  const router = process.env.FLY_ROUTER_APP_NAME;
  return new FlyMachinesProvider({
    apiToken: required('FLY_API_TOKEN'),
    orgSlug: required('FLY_ORG_SLUG'),
    ...(router ? { router: { appName: router, port: 443 } } : {}),
    ...(process.env.FLY_SANDBOX_REGION ? { region: process.env.FLY_SANDBOX_REGION } : {}),
  });
}

/** What a new machine is started with, besides its own ID and token. */
export function sandboxImageConfig() {
  return { image: required('FLY_SANDBOX_IMAGE'), apiOrigin: billingOrigin() };
}

/** FLY_ROUTER_BASE_URL is a host or an https URL. Plain ws is for local testing only. */
export function sandboxRouter() {
  const raw = required('FLY_ROUTER_BASE_URL');
  const secret = required('FLY_ROUTER_SIGNING_SECRET');
  if (secret.length < 32)
    throw new ApiError('internal_error', 'The sandbox router secret is too short.', 503);
  const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  const plain = ['http:', 'ws:'].includes(url.protocol) && process.env.NODE_ENV !== 'production';
  return { url: `${plain ? 'ws' : 'wss'}://${url.host}/ws`, secret };
}
