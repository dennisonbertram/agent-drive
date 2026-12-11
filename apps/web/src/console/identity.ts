import { clerkClient } from '@clerk/nextjs/server';
import { clerkConfigured, testAuthEnabled } from './clerk-auth-state';
import { clerkKeysConfigured } from './clerk-config';

type VerifiedEmailsResolver = (userId: string) => Promise<string[]>;

let testVerifiedEmailsResolver: VerifiedEmailsResolver | null = null;

export function setVerifiedConsoleEmailsResolverForTests(resolver: VerifiedEmailsResolver | null) {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Test email verification overrides are only allowed when NODE_ENV=test.');
  }
  testVerifiedEmailsResolver = resolver;
}

export function consoleIdentityDeletionConfigured() {
  return clerkKeysConfigured(
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
    process.env.CLERK_SECRET_KEY,
  );
}

export async function verifiedConsoleEmails(userId: string): Promise<string[]> {
  if (process.env.NODE_ENV === 'test' && testVerifiedEmailsResolver) {
    const emails = await testVerifiedEmailsResolver(userId);
    return emails.map((email) => email.trim().toLowerCase()).filter(Boolean);
  }
  if (testAuthEnabled()) {
    const configured = (process.env.AGENT_DRIVE_TEST_VERIFIED_EMAILS ?? '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);
    return [...new Set([...configured, `${userId.toLowerCase()}@example.test`])];
  }
  if (!clerkConfigured()) return [];
  if (process.env.NODE_ENV === 'test') {
    return [];
  }
  const client = await clerkClient();
  try {
    const user = await client.users.getUser(userId);
    return user.emailAddresses
      .filter((entry) => entry.verification?.status === 'verified')
      .map((entry) => entry.emailAddress.trim().toLowerCase())
      .filter(Boolean);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404) {
      return [];
    }
    throw error;
  }
}

export async function isVerifiedConsoleEmail(userId: string, email: string): Promise<boolean> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  const verified = await verifiedConsoleEmails(userId);
  return verified.includes(normalized);
}

export async function deleteConsoleIdentity(userId: string) {
  if (!consoleIdentityDeletionConfigured())
    throw new Error('Console identity deletion is not configured.');
  if (process.env.NODE_ENV === 'test') {
    throw new Error('The Clerk identity adapter must be mocked in tests.');
  }
  const client = await clerkClient();
  try {
    await client.users.deleteUser(userId);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404)
      return;
    throw error;
  }
}
