// Small persisted settings (chrome.storage.local) and device registration.

import { EXPIRY_OPTIONS, type ExpiryOption } from '@quickdrop/shared';
import { browser } from 'wxt/browser';
import { api } from './api';

const EXPIRY_KEY = 'defaultExpiry';
const DEVICE_ID_KEY = 'deviceId';
const DEVICE_REGISTERED_AT_KEY = 'deviceRegisteredAt';
const DEVICE_REFRESH_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_EXPIRY: ExpiryOption = '24h';

export async function getDefaultExpiry(): Promise<ExpiryOption> {
  const value = (await browser.storage.local.get(EXPIRY_KEY))[EXPIRY_KEY];
  return (EXPIRY_OPTIONS as readonly unknown[]).includes(value) ? (value as ExpiryOption) : DEFAULT_EXPIRY;
}

export async function setDefaultExpiry(expiry: ExpiryOption): Promise<void> {
  await browser.storage.local.set({ [EXPIRY_KEY]: expiry });
}

/** "Chrome on macOS" style name for the device list. */
function deviceName(): string {
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform;
  const os = /mac/i.test(platform)
    ? 'macOS'
    : /win/i.test(platform)
      ? 'Windows'
      : /cros/i.test(platform)
        ? 'ChromeOS'
        : /linux/i.test(platform)
          ? 'Linux'
          : platform || 'computer';
  return `Chrome on ${os}`;
}

/**
 * Registers this browser as a device at most once a day (it also refreshes "last seen").
 * The id is generated once and kept, so re-registering updates the same device.
 */
export async function registerDeviceIfDue(): Promise<void> {
  const items = await browser.storage.local.get([DEVICE_ID_KEY, DEVICE_REGISTERED_AT_KEY]);
  let id = items[DEVICE_ID_KEY];
  if (typeof id !== 'string') {
    id = crypto.randomUUID();
    await browser.storage.local.set({ [DEVICE_ID_KEY]: id });
  }
  const last = items[DEVICE_REGISTERED_AT_KEY];
  if (typeof last === 'number' && Date.now() - last < DEVICE_REFRESH_MS) return;
  await api.registerDevice({ id: id as string, name: deviceName(), platform: 'chrome' });
  await browser.storage.local.set({ [DEVICE_REGISTERED_AT_KEY]: Date.now() });
}

/** Forget per-account state on sign-out (the device id stays: it belongs to this browser). */
export async function clearAccountState(): Promise<void> {
  await browser.storage.local.remove(DEVICE_REGISTERED_AT_KEY);
}
