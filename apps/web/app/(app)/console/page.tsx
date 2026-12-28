import '../../styles/console-panels.css';
import { Suspense } from 'react';
import { redirect } from 'next/navigation';
import { clerkConfigured, consoleUserId } from '@/src/console/auth';
import { sandboxesConfigured } from '@/src/sandboxes/runtime';
import Console from './console';

export const dynamic = 'force-dynamic';

export default async function ConsolePage() {
  const userId = await consoleUserId();
  if (!userId) redirect('/sign-in');
  return (
    <Suspense>
      <Console
        key={userId}
        clerkEnabled={clerkConfigured()}
        sandboxesEnabled={sandboxesConfigured()}
      />
    </Suspense>
  );
}
