# QuickDrop — Requirements

Requirements for each of the three components. Build order is at the bottom.

---

## 1. Backend (shared by both apps)

### Accounts and login
- Users can create an account and sign in with email and password (Supabase Auth).
- One account works across all of a user's devices.
- Every API request checks the user's login token; requests without a valid token are rejected.
- Later: Google and Apple sign-in.

### Database (Supabase Postgres — file info only)
- Each user has a profile.
- Each file has a record with: owner, name, type, size, upload time, expiry time, storage location, thumbnail, status.
- Each device has a record with: owner, name, platform, last seen.
- Later: a table for sharing links.
- Database rules (row-level security) make sure a user can only ever see or change their own files.
- File contents never go in the database.

### File storage (Cloudflare R2)
- The actual files are stored in R2.
- Files go directly between the device and R2 through short-lived signed links, not through the server.
- The bucket must allow requests (CORS) from the Chrome extension and the mobile app.

### API (Cloudflare Workers)
- **Start an upload:** check the file's size, type and expiry, then return a signed upload link.
- **Finish an upload:** confirm the file actually arrived in R2, then mark it ready.
- **List the inbox:** only files that haven't expired, newest first, a page at a time.
- **Get a file:** return a signed link to either view it in place or download it.
- **Delete a file:** remove it from R2 and from the database.
- **Register a device.**
- Limit how many requests a user can send in a short time.
- Return clear error codes: not logged in, file too large, quota full, not found, expired.

### Expiry and cleanup
- Expiry options: 15 minutes, 1 hour, 24 hours, 7 days, 30 days (may become paid), or no expiry until deleted by hand.
- Expiry is enforced on the server, not just hidden in the app.
- A scheduled job (Workers Cron Trigger) finds expired files, deletes them from R2, then deletes their database records.
- The cleanup runs in batches and can safely be retried, so a failure never leaves files behind for good.
- Uploads that were started but never finished are also cleaned up.
- An R2 lifecycle rule acts as a backup so no file outlives its maximum time.

### Limits
- Maximum size per file.
- Maximum total storage per user.
- Maximum number of active files.
- No "unlimited storage" until the costs are tested.

### Sync
- When a file is added or deleted, devices that are open see it right away (Supabase Realtime).
- Devices also refresh whenever they open.
- The apps don't keep checking for new files on a timer.
- Optional: push notifications for the mobile app.

### Shared code
- `packages/shared`: TypeScript types for files, API requests and responses, error codes, expiry options.
- `packages/validation`: validation rules (size, type, filename, expiry) used by both apps and the server.
- `packages/api`: one API client used by both apps.

### Later (not in the first version)
- Temporary sharing links, with expiry and an optional password.
- Shared clipboard for text and links.
- Paid plans (about $1.99 and $4.99 a month).
- Team workspaces.

---

## 2. Computer (Chrome extension)

### Setup
- Built with WXT, React, TypeScript and Tailwind, on Manifest V3.
- Asks for as few browser permissions as possible.

### Login
- Sign up, sign in and sign out with email.
- Stays signed in between browser restarts.

### Inbox (main screen)
- Opening the popup shows all files straight away.
- Each file shows: name, type icon, size, upload time, live countdown to expiry.
- Clear message when the inbox is empty.
- Files from the phone and from other computers show up in the same list.

### Upload
- Upload with a file picker, drag and drop, or paste from the clipboard.
- Choose an expiry time, with a remembered default.
- Progress bar while uploading.
- An upload keeps going even if the popup closes (Chrome closes the popup when the file picker opens, so this is required).

### Preview (without downloading)
- Images: small previews load first; the full image loads on click.
- PDFs, videos, text files and any other format the browser can display.

### File actions
- Download a file by hand.
- Delete a file, with a confirmation.

### Organization
- Search by file name.
- Filter by file type.
- Sort by newest or expiring soonest.

### Sync
- Refreshes when the popup opens and updates live while it's open.
- Badge on the extension icon when new files arrive.

### Status and errors
- Usage bar showing how much storage is used.
- Clear messages for: offline, logged out, file too large, quota full.

### Later
- Larger dashboard page.
- Right-click "Send to QuickDrop" option.
- Chrome Web Store listing.

---

## 3. Mobile (iOS and Android)

### Setup
- Built with Expo, React Native, TypeScript and Expo Router — one codebase for iOS and Android.
- Needs a custom development build (EAS), because the share sheet doesn't work in Expo Go.

### Login
- Sign up, sign in and sign out with email.
- Login stored securely on the device.

### Inbox (main screen)
- Opening the app shows all files straight away.
- Each file shows: name, type, size, upload time, expiry countdown.
- Pull down to refresh.
- Clear message when the inbox is empty.

### Upload
- Upload from the photo library, including screenshots and videos.
- Upload from the files app, including PDFs and documents.
- Choose an expiry time.
- Show progress, allow cancelling, retry if the connection drops.

### Share sheet
- QuickDrop appears in the iOS share sheet.
- QuickDrop appears in the Android share menu.
- Works for images, files and links.
- Works whether or not the app is already open.

### Preview (without saving)
- Images, videos, PDFs and text files open inside the app without being saved to the phone.

### File actions
- Save a file by hand to Photos or Files, asking for permission when needed.
- Delete a file by swiping, with a confirmation.

### Sync
- Refreshes when the app comes back to the screen and updates live while open.
- Optional notifications: "New file from your computer."

### Polish
- Handles being offline and shows clear errors.
- Dark mode.
- Works with screen readers and other accessibility features.
- Clears temporary files left over from previews and uploads.

### Release
- App icons and splash screen.
- Privacy labels for the App Store and Play Store.
- Testing through TestFlight and Google Play internal testing.
- Submission to both stores.

---

## Build order
1. Backend.
2. Chrome extension first version: login, upload, list, image preview, download, delete.
3. Expiry and cleanup.
4. Mobile app.
