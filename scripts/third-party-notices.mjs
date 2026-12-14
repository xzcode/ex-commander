import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
const output = resolve(root, process.argv[2] ?? 'reports/third-party-notices.txt');
if (relative(root, output).startsWith('..') || isAbsolute(relative(root, output))) throw new Error('Notice output must stay inside the project');
const entries = [];
const missing = [];
let absent = 0;
const licenseName = /^(?:licen[cs]e|copying|notice|copyright)(?:[._-].*)?$/i;
for (const [path, entry] of Object.entries(lock.packages).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
  if (!path.includes('node_modules/') || entry.link) continue;
  const folder = resolve(root, path);
  if (relative(root, folder).startsWith('..')) throw new Error('Invalid lockfile path');
  const manifest = join(folder, 'package.json');
  if (!existsSync(manifest)) { absent++; continue; }
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  const license = typeof pkg.license === 'string' ? pkg.license : typeof pkg.license?.type === 'string' ? pkg.license.type : entry.license ?? 'UNSPECIFIED';
  const files = readdirSync(folder, { withFileTypes: true })
    .filter(file => file.isFile() && licenseName.test(file.name))
    .map(file => file.name).sort();
  const name = pkg.name ?? path;
  const header = [name + '@' + (pkg.version ?? entry.version ?? '?'), 'Path: ' + path, 'Declared license: ' + license];
  if (!files.length) { header.push('No top-level license/notice file found; review upstream source.'); missing.push(name + '@' + pkg.version); }
  const bodies = files.map(file => ['--- ' + file + ' ---', readFileSync(join(folder, file), 'utf8')].join('\n'));
  entries.push([...header, ...bodies].join('\n'));
}
if (!entries.length) throw new Error('Install locked dependencies before generating notices');
const text = [
  'EX Commander — installed npm third-party license and notice inventory',
  'Project source: Apache-2.0. Third-party works remain under their respective terms.',
  'This inventory includes build/dev dependencies installed in the current environment; absent optional/platform dependencies and OS/container base images require separate review.',
  'Installed package entries: ' + entries.length,
  'Absent lockfile package entries: ' + absent,
  'Packages without top-level notice text: ' + missing.length,
  ...missing.map(name => 'Review: ' + name),
  ...entries.map(entry => '\n' + '='.repeat(72) + '\n' + entry),
  ''
].join('\n');
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, text, 'utf8');
console.log('Generated npm notice inventory: ' + entries.length + ' installed entries; ' + missing.length + ' require notice-text review.');
