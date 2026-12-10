import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function run(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function checkStrayArtifacts() {
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  const bad = status
    .split('\n')
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .filter(
      (file) =>
        /^[^/]+\.(png|jpg|jpeg|webp|mp4|mov)$/i.test(file) ||
        file.startsWith('docs/ux-') ||
        file.startsWith('docs/design/shots/'),
    );

  if (bad.length > 0) {
    console.error('Preflight failed: remove stray screenshots or UX dumps before committing:');
    for (const file of bad) {
      console.error(`  - ${file}`);
    }
    process.exit(1);
  }
}

checkStrayArtifacts();
run('pnpm', ['format']);
run('pnpm', ['check:fast']);
