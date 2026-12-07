import type { Metadata } from 'next';
import { currentUser } from '@clerk/nextjs/server';
import { redirect } from 'next/navigation';
import { BrandMark } from '@/app/brand-mark';
import { claimPreview } from '@/src/api/claim';
import { clerkConfigured, consoleUserId } from '@/src/console/auth';
import { formatMetered } from '@/src/format/bytes';
import Claim from './claim';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Connect your FreePi Agent Drive | Agent Drive',
  robots: { index: false },
};

export default async function ClaimPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const userId = await consoleUserId();
  if (!userId) redirect(`/sign-in?redirect_url=${encodeURIComponent(`/claim/${token}`)}`);
  const view = await claimPreview(token, userId);
  // The account is already this login's: nothing to confirm.
  if (view.state === 'yours') redirect('/console');
  // Only the signed-in user's own email is read; test auth has no email.
  const account = clerkConfigured()
    ? ((await currentUser())?.primaryEmailAddress?.emailAddress ?? 'Signed-in account')
    : 'Local test session';
  return (
    <main className="connect-shell">
      <BrandMark />
      <Claim
        token={token}
        account={account}
        clerkEnabled={clerkConfigured()}
        initial={view.state}
        drives={view.state === 'ready' ? view.drives : []}
        storage={view.state === 'ready' ? formatMetered(view.storageBytes) : ''}
      />
    </main>
  );
}
