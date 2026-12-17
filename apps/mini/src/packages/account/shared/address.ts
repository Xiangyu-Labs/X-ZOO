import type { InputOf, ResponseOf } from '@shop/api-client';
import type { CityProvince } from '@/data/cities';
import type { ChosenAddress } from '@/platform';
import type { Region } from '@/ui/region-picker';

export type AddressBody = InputOf<'user.addressCreate'>['body'];
export type UserAddress = ResponseOf<'user.addressDetail'>;

/** What the address form holds while it is being filled in. */
import type { AddressDraft } from '@/session/address-bridge';
export type { AddressDraft } from '@/session/address-bridge';
export {
  beginAddressFlow,
  cancelAddressFlow,
  handBackNewAddress,
  takeImportedAddress,
  takeNewAddress,
} from '@/session/address-bridge';

export const EMPTY_DRAFT: AddressDraft = {
  receiverName: '',
  receiverPhone: '',
  region: null,
  detail: '',
  postCode: null,
  isDefault: false,
};

/** 广东省 → 广东, 广州市 → 广州, 天河区 → 天河: how WeChat's names and the tree's can differ. */
function bare(name: string): string {
  return name.trim().replace(/(省|市|自治区|特别行政区|自治州|地区|盟|区|县|自治县|旗)$/, '');
}

function findNamed<T extends { name: string }>(nodes: readonly T[], name: string): T | undefined {
  const exact = nodes.filter((node) => node.name === name.trim());
  if (exact.length === 1) return exact[0];
  const matches = nodes.filter((node) => bare(node.name) === bare(name));
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * The tree's region for WeChat's three names, or `null` when a level cannot be found. Freight
 * is priced on the ids (an address with no `cityId` quotes none), so an import that does not
 * resolve is finished by hand in the region picker.
 *
 * A municipality comes back from WeChat as 北京市 / 北京市 / 东城区; where the tree has a single
 * city under the province, that city is taken whatever its name.
 */
export function matchRegion(
  provinces: readonly CityProvince[],
  names: { province: string; city: string; district: string },
): Region | null {
  const province = findNamed(provinces, names.province);
  if (!province) return null;
  const city =
    findNamed(province.children, names.city) ??
    (['北京', '上海', '天津', '重庆'].includes(bare(province.name)) &&
    bare(names.city) === bare(province.name) &&
    province.children.length === 1
      ? province.children[0]
      : undefined);
  if (!city) return null;
  if (city.children.length === 0) {
    if (names.district.trim()) return null;
    return {
      provinceId: province.id,
      provinceName: province.name,
      cityId: city.id,
      cityName: city.name,
      districtId: null,
      districtName: null,
    };
  }
  const district = names.district ? findNamed(city.children, names.district) : undefined;
  if (!district) return null;
  return {
    provinceId: province.id,
    provinceName: province.name,
    cityId: city.id,
    cityName: city.name,
    districtId: district.id,
    districtName: district.name,
  };
}

/** WeChat's address as a form draft; the region only when the tree resolves it. */
export function draftFromChosen(
  chosen: ChosenAddress,
  provinces: readonly CityProvince[],
): AddressDraft {
  const normalized = chosen.phone.replace(/[\s()-]/g, '');
  const postCodeInvalid = !!chosen.postCode && !/^\d{6}$/.test(chosen.postCode);
  return {
    receiverName: chosen.name,
    receiverPhone: normalized.replace(/^(?:\+86|0086)(?=1[3-9]\d{9}$)/, ''),
    region: postCodeInvalid ? null : matchRegion(provinces, chosen),
    detail: chosen.detail,
    postCode: chosen.postCode && /^\d{6}$/.test(chosen.postCode) ? chosen.postCode : null,
    isDefault: false,
  };
}

export function draftFromAddress(address: UserAddress): AddressDraft {
  return {
    receiverName: address.receiverName,
    receiverPhone: address.receiverPhone,
    region:
      address.provinceId && address.cityId
        ? {
            provinceId: address.provinceId,
            provinceName: address.provinceName,
            cityId: address.cityId,
            cityName: address.cityName,
            districtId: address.districtId,
            districtName: address.districtName,
          }
        : null,
    detail: address.detail,
    postCode: address.postCode,
    isDefault: address.isDefault,
  };
}

export type AddressErrors = {
  [K in 'receiverName' | 'receiverPhone' | 'region' | 'detail']?: string | undefined;
};

export const ADDRESS_FIELDS = ['receiverName', 'receiverPhone', 'region', 'detail'] as const;

/** The server's rules (`userAddressForm`), checked before sending. */
export function checkAddress(draft: AddressDraft): AddressErrors {
  const errors: AddressErrors = {};
  const name = draft.receiverName.trim();
  if (!name) errors.receiverName = '请填写收货人';
  else if (name.length > 32) errors.receiverName = '收货人最多 32 个字';
  if (!/^1[3-9]\d{9}$/.test(draft.receiverPhone)) errors.receiverPhone = '请填写正确的手机号';
  if (!draft.region) errors.region = '请选择所在地区';
  const detail = draft.detail.trim();
  if (!detail) errors.detail = '请填写详细地址';
  else if (detail.length > 255) errors.detail = '详细地址最多 255 个字';
  return errors;
}

/** The create / update body for a checked draft. */
export function addressBody(draft: AddressDraft & { region: Region }): AddressBody {
  const { region } = draft;
  return {
    receiverName: draft.receiverName.trim(),
    receiverPhone: draft.receiverPhone,
    provinceId: region.provinceId,
    cityId: region.cityId,
    ...(region.districtId ? { districtId: region.districtId } : {}),
    provinceName: region.provinceName,
    cityName: region.cityName,
    ...(region.districtName ? { districtName: region.districtName } : {}),
    detail: draft.detail.trim(),
    ...(draft.postCode ? { postCode: draft.postCode } : {}),
    isDefault: draft.isDefault,
  };
}
