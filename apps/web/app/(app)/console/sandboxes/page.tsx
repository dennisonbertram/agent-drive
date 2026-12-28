import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { clerkConfigured, consoleUserId } from '@/src/console/auth';
import { sandboxesConfigured } from '@/src/sandboxes/runtime';
import { PLANS } from '@/src/billing/policy';
import { SANDBOX_PLANS } from '@/src/sandboxes/policy';
import SandboxesClient from './sandboxes-client';
import '../../../styles/account.css';
import '../../../styles/console-panels.css';
import '../../../styles/sandboxes.css';

export const metadata: Metadata = { title: 'Sandboxes | Agent Drive' };

export const dynamic = 'force-dynamic';

export default async function SandboxesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const userId = await consoleUserId();
  if (!userId) redirect('/sign-in');
  if (!sandboxesConfigured()) redirect('/console');
  const { new: create, drive } = await searchParams;
  const plans = (['developer', 'team'] as const).map((id) => ({
    name: id === 'developer' ? 'Developer' : 'Team',
    dollars: PLANS[id].baseCents / 100,
    hours: SANDBOX_PLANS[id].includedSeconds / 3600,
    concurrent: SANDBOX_PLANS[id].maxConcurrent,
  }));
  return (
    <SandboxesClient
      key={userId}
      clerkEnabled={clerkConfigured()}
      plans={plans}
      openCreate={create === '1'}
      initialDrive={typeof drive === 'string' ? drive : undefined}
    />
  );
}
