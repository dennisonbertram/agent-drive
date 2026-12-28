import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { clerkConfigured, consoleUserId } from '@/src/console/auth';
import { sandboxesConfigured } from '@/src/sandboxes/runtime';
import SettingsClient from './settings-client';
import '../../../styles/account.css';

export const metadata: Metadata = { title: 'Activity & deletion | Agent Drive' };

export const dynamic = 'force-dynamic';

export default async function SettingsPage() {
  if (!(await consoleUserId())) redirect('/sign-in');
  return (
    <SettingsClient clerkEnabled={clerkConfigured()} sandboxesEnabled={sandboxesConfigured()} />
  );
}
