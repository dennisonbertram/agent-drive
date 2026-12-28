import { KMSClient } from '@aws-sdk/client-kms';
import { ApiError } from '../api/errors';
import { billingOrigin } from '../billing/policy';
import { FlyMachinesProvider } from './fly-provider';
import { AwsKmsSandboxCipher, type SandboxSecretCipher } from './kms';
import type { SandboxProvider } from './provider';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new ApiError('internal_error', 'Sandboxes are not configured.', 503);
  return value;
}

/** Whether this deployment can start sandboxes. The console hides them until it can. */
export function sandboxesConfigured() {
  return [
    'FLY_API_TOKEN',
    'FLY_ORG_SLUG',
    'FLY_SANDBOX_IMAGE',
    'FLY_ROUTER_BASE_URL',
    'FLY_ROUTER_SIGNING_SECRET',
  ].every((name) => Boolean(process.env[name]));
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

/**
 * Encrypts drive keys for unattended wake. Throws 503 unless a KMS key is configured, so a drive key
 * is never stored any other way.
 */
export function sandboxSecretCipher(): SandboxSecretCipher {
  const keyId = required('SANDBOX_SECRETS_KMS_KEY_ID');
  const region = /^arn:[\w-]+:kms:([\w-]+):/u.exec(keyId)?.[1];
  // Without these the AWS SDK finds credentials itself, for example an instance role.
  const accessKeyId = process.env.SANDBOX_SECRETS_KMS_ACCESS_KEY_ID;
  const credentials = accessKeyId
    ? { accessKeyId, secretAccessKey: required('SANDBOX_SECRETS_KMS_SECRET_ACCESS_KEY') }
    : undefined;
  return new AwsKmsSandboxCipher(
    keyId,
    new KMSClient({
      maxAttempts: 2,
      ...(region ? { region } : {}),
      ...(credentials ? { credentials } : {}),
    }),
  );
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
