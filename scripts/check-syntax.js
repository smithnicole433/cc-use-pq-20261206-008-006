import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const files = [
  'server.js',
  'terminal.js',
  ...['lib', 'scripts', 'tests'].flatMap(folder =>
    readdirSync(folder, { recursive: true }).filter(path => path.endsWith('.js'))
      .map(path => join(folder, path))
  )
];
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
process.stdout.write('Checked ' + files.length + ' JavaScript modules\n');
