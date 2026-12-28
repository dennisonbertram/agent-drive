import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { clerkConfigured, consoleUserId } from '@/src/console/auth';
import { sandboxesConfigured } from '@/src/sandboxes/runtime';
import SandboxDetailClient from './sandbox-detail-client';
import '../../../../styles/account.css';
import '../../../../styles/console-panels.css';
import '../../../../styles/sandboxes.css';

export const metadata: Metadata = { title: 'Sandbox | Agent Drive' };

export const dynamic = 'force-dynamic';

export default async function SandboxPage({ params }: { params: Promise<{ id: string }> }) {
  const userId = await consoleUserId();
  if (!userId) redirect('/sign-in');
  if (!sandboxesConfigured()) redirect('/console');
  const { id } = await params;
  return <SandboxDetailClient key={`${userId}:${id}`} id={id} clerkEnabled={clerkConfigured()} />;
}
