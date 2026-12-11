import { NextResponse } from 'next/server';
import { getPool } from '@/src/db/client';

export const dynamic = 'force-dynamic';

export async function checkHealth(
  ping: () => Promise<unknown> = () => getPool().query('SELECT 1'),
): Promise<{ status: number; body: { ok: boolean; db: 'ok' | 'error' } }> {
  try {
    await ping();
    return { status: 200, body: { ok: true, db: 'ok' } };
  } catch {
    return { status: 503, body: { ok: false, db: 'error' } };
  }
}

export async function GET() {
  const { status, body } = await checkHealth();
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
