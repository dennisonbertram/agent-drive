import { currentUser } from '@clerk/nextjs/server';
import { redirect } from 'next/navigation';
import { BrandMark } from '@/app/brand-mark';
import { clerkConfigured, consoleUserId } from '@/src/console/auth';
import Authorize from './authorize';

export const dynamic = 'force-dynamic';

// OAuth authorization endpoint for the remote MCP server (docs/remote-mcp.md).
export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(await searchParams))
    if (typeof value === 'string') query.set(name, value);
  const userId = await consoleUserId();
  if (!userId) redirect(`/sign-in?redirect_url=${encodeURIComponent(`/authorize?${query}`)}`);
  // Only the signed-in user's own email is read; test auth has no email.
  const email = clerkConfigured()
    ? ((await currentUser())?.primaryEmailAddress?.emailAddress ?? '')
    : '';
  return (
    <main className="connect-shell">
      <BrandMark />
      <Authorize key={userId} query={query.toString()} email={email} />
    </main>
  );
}
