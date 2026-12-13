import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: {
    name: 'QuickDrop',
    description: 'A temporary file inbox shared between your computer and your phone.',
    // Pins the extension ID to mnognblemdohipiboopjpbiodihcnlnj for unpacked installs, so the
    // API and the R2 bucket can allow exactly this origin (CORS). Public key only; not a secret.
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAu5qlriuF3HwWP4wU2YzazGpUecwSMwysuMlCEikSIyRl6aDTIjpjrtZYm+u1MipKww8A5GXWIu6QTTRSCccz+TjRKzNEPUYpIzmqYMNp0grA3Y17l4YsgOXaIcQLaqmFUWXImcO3+7hUYvMlALYkUd2kvdyIXGq9IqA86Ep5nfrpuN+GU/nvTI6iLlfOa2PsAHkie7EhOS/AoppZv1/uBy8pHbdiU3vc/ewa4tBEEnBWMo/BxJcxjFP/LO9mCugEch1vC4/l+eKeimaCbFikZnPQcRN/mvZFgxB+DYPSGfLwdaWnlQZ38VFEKxrR43wcnRQ7j+VRNEV86yM01oEslQIDAQAB',
    // storage: login session + settings. offscreen: uploads keep running after the popup closes.
    // unlimitedStorage: queued files wait in IndexedDB until uploaded (up to 100 MB each).
    // No host permissions: requests to the API and R2 go through normal CORS.
    permissions: ['storage', 'offscreen', 'unlimitedStorage'],
    action: { default_title: 'QuickDrop' },
    // runtime.getContexts (used to find the offscreen uploader) needs Chrome 116.
    minimum_chrome_version: '116',
  },
});
