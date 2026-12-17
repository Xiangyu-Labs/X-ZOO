import type { Region } from '@/ui/region-picker';
import { currentScope, currentToken, identityStamp, onIdentityChange } from './session';

export interface AddressDraft {
  receiverName: string;
  receiverPhone: string;
  region: Region | null;
  detail: string;
  postCode: string | null;
  isDefault: boolean;
}

// Main-bundle handoff, not a persistent draft shared across launches. A new
// flow supersedes a cancelled one. Only a short id appears in navigation.
interface AddressFlow {
  key: string;
  owner: string;
  stamp: number;
  expires: number;
  draft: AddressDraft | null;
  waiting: boolean;
  result: string | null;
}
let active: AddressFlow | null = null;
onIdentityChange(() => {
  active = null;
});
export function beginAddressFlow(draft: AddressDraft | null, waiting: boolean): string {
  const key = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  active = currentToken()
    ? {
        key,
        draft,
        waiting,
        owner: currentScope(),
        stamp: identityStamp(),
        expires: Date.now() + 5 * 60_000,
        result: null,
      }
    : null;
  return key;
}
function match(key: string | undefined): AddressFlow | null {
  if (!active || !key || active.key !== key) return null;
  if (
    active.expires <= Date.now() ||
    active.stamp !== identityStamp() ||
    active.owner !== currentScope()
  ) {
    active = null;
    return null;
  }
  return active;
}
export function cancelAddressFlow(key: string) {
  if (active?.key === key) active = null;
}
export function takeImportedAddress(key: string | undefined): AddressDraft | null {
  const flow = match(key);
  if (!flow) return null;
  const value = flow.draft;
  flow.draft = null;
  if (!flow.waiting) active = null;
  return value;
}
export function handBackNewAddress(key: string | undefined, id: string) {
  const flow = match(key);
  if (flow?.waiting && flow.result === null) flow.result = id;
}
export function takeNewAddress(key: string | undefined): string | null {
  const flow = match(key);
  if (!flow) return null;
  active = null;
  return flow.result;
}
