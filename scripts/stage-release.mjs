// Copies the built, verified extension into its own immutable release folder.
// Nimbalyst runs that copy, so builds in this checkout never touch it.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, cp, mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
execFileSync(process.execPath, [path.join(root, 'scripts', 'verify-package.mjs')], { stdio: 'inherit' });

const { version } = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
const contents = ['manifest.json', 'package.json', 'README.md', 'LICENSE', 'dist'];

const hash = createHash('sha256');
for (const entry of contents) {
  const base = path.join(root, entry);
  const files = entry === 'dist'
    ? (await readdir(base, { recursive: true, withFileTypes: true }))
      .filter((file) => file.isFile())
      .map((file) => path.join(file.parentPath, file.name))
      .sort()
    : [base];
  for (const file of files) {
    hash.update(`${path.relative(root, file).replaceAll('\\', '/')}\0`).update(await readFile(file));
  }
}

const dataHome = process.env.LOCALAPPDATA ?? path.join(os.homedir(), '.local', 'share');
const releases = path.join(dataHome, 'Nimbalyst-Tracker-Plus', 'releases');
const release = path.join(releases, `${version}-${hash.digest('hex').slice(0, 12)}`);
// Nimbalyst names the install after this folder, so it must stay the same.
const extension = path.join(release, 'Nimbalyst Tracker Deluxe');

const exists = await access(release).then(() => true, () => false);
if (!exists) {
  const staging = `${release}.staging`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(path.join(staging, path.basename(extension)), { recursive: true });
  for (const entry of contents) {
    await cp(path.join(root, entry), path.join(staging, path.basename(extension), entry), { recursive: true });
  }
  await rename(staging, release);
}
console.log(`${exists ? 'Already staged' : 'Staged'}: ${extension}`);
console.log('Install that folder with the Extension Dev extension_install tool.');
