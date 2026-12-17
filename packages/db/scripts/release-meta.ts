import fs from 'node:fs';
import path from 'node:path';
import { releaseFiles } from './inventory';

const { checksums, inventory, file, doc } = releaseFiles(path.resolve(import.meta.dirname, '..'));
const previous = fs.existsSync(file)
  ? (JSON.parse(fs.readFileSync(file, 'utf8')) as unknown[])
  : [];
if (JSON.stringify(previous) !== JSON.stringify(checksums.slice(0, previous.length)))
  throw new Error('Existing seals are immutable. Restore historical SQL and append a migration.');
fs.writeFileSync(file, JSON.stringify(checksums, null, 2) + '\n');
fs.writeFileSync(
  doc,
  fs
    .readFileSync(doc, 'utf8')
    .replace(
      /(## 1\. Table inventory\n)[\s\S]*?(### Required extension)/,
      (_, title, tail) => title + '\n' + inventory + '\n\n' + tail,
    ),
);
