import type { Metadata } from 'next';
import '../../styles/share.css';
import RequestClient from './request-client';

export const metadata: Metadata = {
  title: 'Send files · Agent Drive',
  robots: { index: false, follow: false },
};

export default async function FileRequestPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <RequestClient id={id} />;
}
