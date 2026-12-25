# BillVault — Global Date-Wise Google Drive Bill Organizer (PWA)

BillVault is a Progressive Web App (PWA) hosted on Vercel that connects **globally** to a single Google Drive account so every phone, tablet, or computer opens straight into your bills with **no Google Sign-In required on new devices**.

## How Global Google Drive Works

- All Google Drive API calls run securely on Vercel Serverless Functions (`/api/*`) using environment variables stored in Vercel (never exposed in the browser or GitHub).
- Every bill is automatically stored date-wise in:
  ```text
  Bills/YYYY/MM-Month/YYYY-MM-DD/
  └── 2026-12-22_Vendor-Name_450.00.jpg
  ```

## One-Time Setup on Vercel

1. In **Google Cloud Console → Google Auth Platform → Clients → BillVault Web**, add under **Authorized redirect URIs**:
   ```text
   https://<your-app>.vercel.app/api/auth/callback
   ```
2. In **Vercel → Project Settings → Environment Variables**, add:
   - `GOOGLE_CLIENT_ID`
   - `GOOGLE_CLIENT_SECRET`
   - *(Optional)* `DRIVE_ROOT_FOLDER` (default: `Bills`)
   - *(Optional)* `APP_PIN` (optional one-time passcode required only when creating the very first Admin account)
3. Redeploy on Vercel.
4. Visit `https://<your-app>.vercel.app/api/auth/start` **once**, sign in with your Google Drive account, and copy the displayed `GOOGLE_REFRESH_TOKEN`.
5. Add `GOOGLE_REFRESH_TOKEN` to **Vercel → Settings → Environment Variables** and click **Redeploy**.
6. *(Recommended)* In **Google Cloud Console → Google Auth Platform → Audience**, click **Publish App** so the refresh token never expires after 7 days.

## Multi-User Roles (Admin & View-Only User)

- On first visit after connecting Google Drive, BillVault prompts you to create the initial **Admin** account (stored securely in `Bills/billvault-users.json` with salted `scrypt` password hashes and signed `HttpOnly` session cookies — no external database needed).
- **Admin**: Full access — scan/add bills, edit bills, mark paid/unpaid, delete bills, configure Drive/AI, and create/edit/disable/delete user accounts under **Users**.
- **User (View-Only)**: Strictly read-only — browse Overview, Date Folders, Firm Folders, and All Bills, preview/download receipt images & PDFs, export CSV, enable due-bill push notifications, and change their own password. All write/delete/admin endpoints reject non-Admin sessions server-side with `403 Forbidden`.
