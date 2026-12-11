// The drive's recovery kit, as the approval page shows it and the hosted recovery_kit tool returns
// it. No imports: the web console bundles this file directly.
export function recoveryKit(kit: { driveName: string; driveId: string; key: string }) {
  const file = { format: 'agent-drive-key-v1', driveId: kit.driveId, key: kit.key };
  const note = [
    'Agent Drive recovery kit',
    `Drive: ${kit.driveName}`,
    `Drive ID: ${kit.driveId}`,
    `Key: ${kit.key}`,
    '',
    'Anyone with this key and access to your account can open the drive. Keep it private.',
  ].join('\n');
  return { file, note };
}
