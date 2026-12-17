import { readFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import '../domains.gen';
import { allNotificationEvents } from './notification.registry';

it('keeps the deployment seed aligned with every registered notification', () => {
  const seeds = JSON.parse(
    readFileSync(
      new URL('../../../db/seed-data/notification-templates.json', import.meta.url),
      'utf8',
    ),
  ) as { code: string }[];
  expect(seeds).toHaveLength(allNotificationEvents().length);
  for (const { code, name, audience, variables } of allNotificationEvents()) {
    expect(seeds.find((r) => r.code === code)).toEqual({ code, name, audience, variables });
  }
});
