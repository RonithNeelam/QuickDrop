import { useEffect, useState } from 'react';
import { browser } from 'wxt/browser';
import type { Jobs } from '../lib/jobStore';
import { JOBS_KEY } from '../lib/uploads';

/** Live view of the upload queue kept by the background (chrome.storage.session). */
export function useUploadJobs(): Jobs {
  const [jobs, setJobs] = useState<Jobs>({});
  useEffect(() => {
    let active = true;
    browser.storage.session.get(JOBS_KEY).then((items) => {
      if (active) setJobs((items[JOBS_KEY] as Jobs | undefined) ?? {});
    });
    const listener = (changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area === 'session' && changes[JOBS_KEY]) setJobs((changes[JOBS_KEY].newValue as Jobs | undefined) ?? {});
    };
    browser.storage.onChanged.addListener(listener);
    return () => {
      active = false;
      browser.storage.onChanged.removeListener(listener);
    };
  }, []);
  return jobs;
}

/**
 * Current time for countdowns. Ticks every second when `fast` (a file expires within
 * the hour), else every 30 s. Purely local: it never calls the server.
 */
export function useNow(fast: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), fast ? 1000 : 30_000);
    return () => clearInterval(id);
  }, [fast]);
  return now;
}

export function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  return online;
}
