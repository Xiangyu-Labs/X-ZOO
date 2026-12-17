import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NewAgreement, NewCity, NewExpressCompany } from '../schema/reference';
import type { NewNotificationTemplate } from '../schema/notification';

/**
 * The reference rows the seed inserts.
 *
 * Cities and courier companies come from the committed `seed-data/*.json`.
 * Agreements and notification templates are seeded as **shells**: the code and
 * the title are the contract the application relies on, the body is
 * installation-specific and is typed by an operator.
 */

const seedDataDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../seed-data');

async function readJson<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(`${seedDataDir}/${name}`, 'utf8')) as T;
}

export async function loadCities(): Promise<NewCity[]> {
  return readJson<NewCity[]>('cities.json');
}

export async function loadExpressCompanies(): Promise<NewExpressCompany[]> {
  return readJson<NewExpressCompany[]>('express-companies.json');
}

/**
 * Legal texts. There is no 付费会员协议, 代理商规则, 积分协议 or 分销说明 —
 * they described retired features.
 */
export const agreementShells: NewAgreement[] = [
  { code: 'user_service', title: '用户协议', sortOrder: 10 },
  { code: 'privacy_policy', title: '隐私协议', sortOrder: 20 },
  { code: 'account_cancellation', title: '注销协议', sortOrder: 30 },
  { code: 'about_us', title: '关于我们', sortOrder: 40 },
];

/** Generated from the live event registry, never a second variable list. */
export function loadNotificationTemplates() {
  return readJson<NewNotificationTemplate[]>('notification-templates.json');
}
