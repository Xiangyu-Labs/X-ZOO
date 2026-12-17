import { screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { renderAdmin } from '@/test/render';
import { Consent } from './consent';

it('distinguishes applications with the same name and posts only the displayed approval', () => {
  const names = { clientName: '助手', adminName: '管理员', account: 'admin' };
  const { container } = renderAdmin(
    <>
      <Consent {...names} clientId="app1" receiver="https://first.example/return" nonce="one" />
      <Consent {...names} clientId="app2" receiver="https://second.example/return" nonce="two" />
    </>,
  );
  for (const id of [
    'app1',
    'app2',
    'https://first.example/return',
    'https://second.example/return',
  ])
    expect(screen.getByText(id)).toBeInTheDocument();
  const forms = [...container.querySelectorAll('form')];
  expect(forms.map((form) => Object.fromEntries(new FormData(form)))).toEqual([
    { approval: 'one' },
    { approval: 'two' },
  ]);
  expect(screen.queryByText(/每一次操作都会记入/)).toBeNull();
});
