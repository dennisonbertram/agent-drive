import { clerkKeysConfigured } from './clerk-config';

export function testModeRequested() {
  return process.env.AGENT_DRIVE_TEST_AUTH === '1';
}

export function testSecret() {
  const secret = process.env.AGENT_DRIVE_TEST_AUTH_SECRET;
  return secret && secret.length >= 32 ? secret : undefined;
}

export function testAuthEnabled() {
  return process.env.NODE_ENV === 'development' && testModeRequested() && !!testSecret();
}

export function clerkConfigured() {
  return (
    !testModeRequested() &&
    clerkKeysConfigured(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY, process.env.CLERK_SECRET_KEY)
  );
}
