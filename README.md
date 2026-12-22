# BillVault — Date-Wise Google Drive Bill Organizer (PWA)

BillVault is a lightweight, privacy-first Progressive Web App (PWA) for storing, organizing, and searching your bills **date-wise** directly inside your own **Google Drive**.

## Features

- **Automatic Date-Wise Google Drive Folders**: Every bill is automatically organized into:
  ```text
  Bills/
  └── 2026/
      └── 12-December/
          └── 2026-12-22/
              ├── 2026-12-22_FreshMart-Superstore_2450.50.jpg
              └── 2026-12-22_City-Power-Electric_3180.00.pdf
  ```
- **Camera Capture & Multi-File Uploads**: Snap receipt photos directly on mobile or drag-and-drop images and PDFs on desktop.
- **Full Bill Details**: Record date, vendor/title, amount, currency (`INR`, `USD`, `EUR`, `GBP`, etc.), category, and notes.
- **Smart Date Move**: Editing a bill's date automatically moves its attached files into the new Google Drive date folder.
- **Interactive Dashboard & Date Explorer**: Monthly spending bar chart, category breakdown, Year → Month → Date folder tree, full-text search, filters, and CSV export.
- **Local Vault (Demo / Offline Mode)**: Works immediately in the browser using IndexedDB—no setup required to test—with one-click **Sync Local Bills to Drive** once you connect Google Drive.
- **Zero Backend / Privacy-First**: Connects straight from your browser to Google Drive using the least-privilege `drive.file` OAuth 2.0 scope.

## Quick Start on Windows

No Node.js or Python installation is required!

1. Double-click `start.bat` (or run `powershell -ExecutionPolicy Bypass -File .\start-server.ps1 -Port 8080 -OpenBrowser`).
2. Your browser will open `http://localhost:8080`.
3. Explore right away in **Local Vault (Demo) Mode**, or connect Google Drive in **Drive & Settings**.

## Connecting Your Google Drive (One-Time 5-Minute Setup)

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create a project (e.g., `BillVault`).
2. Go to **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.
3. Go to **Google Auth Platform (OAuth consent screen)** → choose **External** → enter app name (`BillVault`) and your email → add your Gmail address under **Audience / Test users**.
4. Go to **Clients / Credentials → Create OAuth client ID** → Application type: **Web application**.
5. Under **Authorized JavaScript origins**, add the exact URL where you run BillVault:
   - Local: `http://localhost:8080`
   - Deployed (if using GitHub Pages / Netlify / Vercel): `https://your-site-url.com`
6. Copy the **Client ID** (`...apps.googleusercontent.com`), open BillVault → **Drive & Settings**, paste it in, and click **Sign in & Connect Google Drive**.

## Using on Your Phone (Installable PWA)

To use BillVault on your phone with camera capture:
1. Deploy this folder (static files, zero build step) to **GitHub Pages**, **Netlify Drop**, **Vercel**, or **Cloudflare Pages** (HTTPS is required for mobile PWA installation and camera access).
2. Add your HTTPS deployment URL to **Authorized JavaScript origins** in Google Cloud Console.
3. Open the URL in Chrome (Android) or Safari (iOS) and choose **Add to Home Screen** / **Install App**.
