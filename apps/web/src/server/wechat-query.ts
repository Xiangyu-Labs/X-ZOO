import {
  searchParamsToObject,
  wechatVerifyQuery,
  wechatEventQuery,
} from '@shop/contracts/conventions';

/** Parse once without collapsing repeated parameters or touching the signed bytes. */
export function wechatQuery(request: Request): Record<string, string | undefined> | null {
  const raw = searchParamsToObject(new URL(request.url).searchParams);
  if (Object.values(raw).some(Array.isArray)) return null;
  const parsed = (request.method === 'GET' ? wechatVerifyQuery : wechatEventQuery).safeParse(raw);
  return parsed.success ? parsed.data : null;
}
