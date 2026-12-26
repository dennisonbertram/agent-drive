import { createHmac } from 'node:crypto';

export const TICKET_SECONDS = 60;

export type SandboxTicket = {
  sandboxId: string;
  appName: string;
  machineId: string;
  mode: 'shell' | 'exec';
  /** Unix seconds. */
  exp: number;
};

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function assertSecret(secret: string) {
  if (secret.length < 32) throw new Error('The router signing secret is too short.');
}

/**
 * What the router must present to this sandbox's ad-sandboxd with every connection. Fly passes it on
 * as the `state` of `fly-replay-src`. infra/sandbox-router/server.mjs derives the same value.
 */
export function deriveReplayState(sandboxId: string, routerSecret: string) {
  assertSecret(routerSecret);
  return createHmac('sha256', routerSecret).update(`replay-state:${sandboxId}`).digest('base64url');
}

/** An HS256 JWT. infra/sandbox-router/server.mjs verifies it and accepts only this exact header. */
export function signSandboxTicket(ticket: SandboxTicket, secret: string) {
  assertSecret(secret);
  const signed = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(ticket)}`;
  return `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`;
}
