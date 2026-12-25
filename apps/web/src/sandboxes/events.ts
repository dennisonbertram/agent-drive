import type { KeyMode } from './provider';

type Ids = { accountId: string; sandboxId: string; driveId?: string | null; keyMode: KeyMode };
type Timed = Ids & { durationSec: number };

export type SandboxEvents = {
  // A refused create has no sandbox row yet.
  'sandbox.create_requested': Omit<Ids, 'sandboxId'> & { sandboxId?: string };
  /** durationSec: from create or wake until ready. */
  'sandbox.ready': Timed;
  /** durationSec: running time. */
  'sandbox.stopped': Timed;
  'sandbox.woken': Ids;
  'sandbox.revoked': Ids;
  'sandbox.deleted': Ids;
  'sandbox.delete_blocked_pending': Ids;
  /** durationSec: command run time. */
  'sandbox.exec_completed': Timed;
};
export type SandboxEventName = keyof SandboxEvents;

const isUuid = (value: unknown) =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);

// The only fields that can be emitted. Values are checked as well as names, so a path, command or
// key passed in the wrong field is dropped too.
const ALLOWED: Record<keyof Timed, (value: unknown) => boolean> = {
  accountId: isUuid,
  sandboxId: isUuid,
  driveId: isUuid,
  keyMode: (value) => value === 'ephemeral_seal' || value === 'unattended_bundle',
  durationSec: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0,
};

export function sandboxEvent<Name extends SandboxEventName>(
  event: Name,
  fields: SandboxEvents[Name],
): { event: Name } & Partial<Timed> {
  const input = fields as Record<string, unknown>;
  const safe = Object.entries(ALLOWED)
    .filter(([name, valid]) => valid(input[name]))
    .map(([name]) => [name, input[name]]);
  return { event, ...Object.fromEntries(safe) };
}

export function emitSandboxEvent<Name extends SandboxEventName>(
  event: Name,
  fields: SandboxEvents[Name],
) {
  console.info(JSON.stringify(sandboxEvent(event, fields)));
}
