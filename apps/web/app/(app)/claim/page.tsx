import type { Metadata } from 'next';
import { currentUser } from '@clerk/nextjs/server';
import { BrandMark } from '@/app/brand-mark';
import { clerkConfigured, consoleUserId } from '@/src/console/auth';
import Claim from './claim';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Connect your FreePi Agent Drive | Agent Drive',
  robots: { index: false },
};

// The claim token is in the URL fragment (#t=…), which never reaches the server. This page is not
// sign-in protected by the proxy: a server redirect to sign-in would drop the fragment before the
// browser could save it. The client keeps the token in sessionStorage and sends it only in POSTs.
export default async function ClaimPage() {
  const userId = await consoleUserId();
  // Only the signed-in user's own email is read; test auth has no email.
  const account = !userId
    ? ''
    : clerkConfigured()
      ? ((await currentUser())?.primaryEmailAddress?.emailAddress ?? 'Signed-in account')
      : 'Local test session';
  return (
    <main className="connect-shell">
      <BrandMark />
      <Claim account={account} clerkEnabled={clerkConfigured()} />
    </main>
  );
}
