import { fireEvent, screen } from '@testing-library/react';
import { it, expect } from 'vitest';
import { useSession } from '@/session/session';
import { serveApi } from '@/test/fake-api';
import { renderPage } from '@/test/render';
import PointsPage from './index';

it('签到后可兑换，未使用的券可以退回', async () => {
  useSession.setState({ session: { status: 'signed-in', token: 't' } });
  let signed = false,
    redeemed = false,
    returned = false;
  const calls = serveApi({
    'GET /api/v1/points': () => ({
      body: {
        balance: signed && (!redeemed || returned) ? 5 : 0,
        signed,
        offers: [
          {
            templateId: '7',
            name: '新年券',
            discountAmount: '1.00',
            minSpend: '0.00',
            cost: 5,
            available: true,
          },
        ],
        entries: redeemed
          ? [
              {
                id: '3',
                label: '兑换 · 新年券',
                delta: -5,
                createdAt: '2026-12-01T12:00:00Z',
                returnable: !returned,
              },
            ]
          : [],
      },
    }),
    'POST /api/v1/points/check-ins': () => {
      signed = true;
      return { body: { added: true } };
    },
    'POST /api/v1/points/exchanges': () => {
      redeemed = true;
      return { body: { id: '25' } };
    },
    'POST /api/v1/points/exchanges/3/return': () => {
      returned = true;
      return { body: { id: '3' } };
    },
  });
  await renderPage(<PointsPage />);
  fireEvent.click(await screen.findByText('签到 +5'));
  await screen.findByText('今日已签到');
  fireEvent.click(screen.getByText('5 积分兑换'));
  fireEvent.click(await screen.findByText('退回'));
  await screen.findByText('5');
  expect(calls.find((c) => c.key === 'POST /api/v1/points/exchanges')?.body).toMatchObject({
    templateId: '7',
    cost: 5,
    key: expect.stringMatching(/^mini-/),
  });
  expect(returned).toBe(true);
});
