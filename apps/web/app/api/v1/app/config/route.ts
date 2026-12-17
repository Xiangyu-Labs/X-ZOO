import { systemAppConfigGet } from '@shop/contracts/system/system.app.contract';
import * as system from '@shop/core/system';
import { handle } from '../../../../../src/server';

/**
 * `/api/v1/app/config` — 小程序启动配置.
 *
 * Public: the mini-program reads it on launch, before there is a session, to
 * paint the theme and tab bar and decide which sign-in to offer.
 *
 * Holders of the same public payload and source save get a bodyless 304.
 * Reader recovery changes the tag even without a save. The per-request
 * server clock remains outside this weak tag.
 */
export const GET = handle(systemAppConfigGet, async (ctx) => {
  const config = await system.appConfigGet(ctx);
  if (ctx.etag(config.version, { weak: true })) ctx.notModified();
  return config;
});

export const dynamic = 'force-dynamic';
