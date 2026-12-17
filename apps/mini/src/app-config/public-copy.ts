import type { AppConfig } from './app-config';

const text = (v: unknown) => typeof v === 'string';
const nullable = (v: unknown) => v === null || text(v);
const flag = (v: unknown) => typeof v === 'boolean';
const strings = (v: unknown) => Array.isArray(v) && v.every(text);
const colour = (v: unknown) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

/** Validate before touching any store. No runtime schema library in the main package.
 * Display switches and the image CDN have documented defaults for older clients. */
export function validLaunchCopy(raw: unknown): raw is AppConfig {
  if (!raw || typeof raw !== 'object') return false;
  const a = raw as AppConfig;
  const theme = a.appearance?.theme;
  const bar = a.appearance?.tabBar;
  const scenes = a.subscribeScenes;
  const templates = a.subscribeTemplates;
  const ad = a.splashAd;
  return (
    typeof a.version === 'string' &&
    !!a.version &&
    !/["\r\n]/.test(a.version) &&
    text(a.serverTime) &&
    Number.isFinite(Date.parse(a.serverTime)) &&
    text(a.name) &&
    strings(a.webviewDomains) &&
    (a.assetOrigin === undefined || nullable(a.assetOrigin)) &&
    text(a.share?.title) &&
    text(a.share?.synopsis) &&
    nullable(a.share?.image) &&
    nullable(a.logo?.main) &&
    nullable(a.logo?.login) &&
    nullable(a.logo?.square) &&
    nullable(a.logo?.favicon) &&
    flag(a.auth?.wechatOa) &&
    flag(a.auth?.wechatMini) &&
    flag(a.auth?.phone) &&
    flag(a.auth?.wechatRequiresPhone) &&
    flag(a.payments?.wechat) &&
    ['none', 'mini-program', 'phone'].includes(a.support?.kind) &&
    nullable(a.support?.phone) &&
    nullable(a.support?.qrcodeUrl) &&
    flag(ad?.enabled) &&
    nullable(ad?.imageUrl) &&
    Number.isInteger(ad?.seconds) &&
    ad.seconds > 0 &&
    (ad.link === null || (typeof ad.link === 'object' && text(ad.link?.kind))) &&
    strings(scenes?.checkout) &&
    strings(scenes?.groupbuyCheckout) &&
    strings(scenes?.presaleCheckout) &&
    strings(scenes?.refundApply) &&
    strings(scenes?.returnShipment) &&
    strings(templates?.orderCreate) &&
    strings(templates?.orderPay) &&
    strings(templates?.orderUnpaid) &&
    strings(templates?.orderShip) &&
    strings(templates?.refund) &&
    colour(theme?.primaryColor) &&
    colour(theme?.primaryContrastColor) &&
    colour(theme?.priceColor) &&
    (theme?.accentColor === null || colour(theme?.accentColor)) &&
    ['none', 'small', 'medium', 'large'].includes(theme?.radius) &&
    colour(bar?.color) &&
    colour(bar?.selectedColor) &&
    colour(bar?.backgroundColor) &&
    Array.isArray(bar?.items) &&
    bar.items.length === 4 &&
    bar.items.every(
      (i, n) =>
        i?.key === ['home', 'category', 'cart', 'me'][n] &&
        !!i.label &&
        text(i.label) &&
        nullable(i.iconUrl) &&
        nullable(i.selectedIconUrl),
    ) &&
    (a.display === undefined ||
      (typeof a.display === 'object' &&
        a.display !== null &&
        !Array.isArray(a.display) &&
        Object.values(a.display).every(flag)))
  );
}
