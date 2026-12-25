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

/** An HS256 JWT. infra/sandbox-router/server.mjs verifies it and accepts only this exact header. */
export function signSandboxTicket(ticket: SandboxTicket, secret: string) {
  if (secret.length < 32) throw new Error('The router signing secret is too short.');
  const signed = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(ticket)}`;
  return `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`;
}
