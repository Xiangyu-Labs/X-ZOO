import { writeFileSync } from 'node:fs';
import path from 'node:path';
import '../src/domains.gen';
import { allNotificationEvents } from '../src/notification';

const rows = allNotificationEvents()
  .map(({ code, name, audience, variables }) => ({ code, name, audience, variables }))
  .sort((a, b) => a.code.localeCompare(b.code, 'en'));
writeFileSync(
  path.resolve(import.meta.dirname, '../../db/seed-data/notification-templates.json'),
  JSON.stringify(rows, null, 2) + '\n',
);
