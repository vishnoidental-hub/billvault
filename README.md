# BillVault — Date-Wise Google Drive Bill Organizer (PWA)

BillVault is a lightweight, privacy-first Progressive Web App (PWA) for storing, organizing, and searching your bills **date-wise** directly inside your own **Google Drive**.

## Features

- **Automatic Date-Wise Google Drive Folders**: Every bill is automatically organized into:
  ```text
  Bills/
  └── 2026/
      └── 12-December/
          └── 2026-12-22/
              ├── 2026-12-22_Vendor-Name_2450.50.jpg
              └── 2026-12-22_Electric-Bill_3180.00.pdf
  ```
- **Camera Capture & Multi-File Uploads**: Snap receipt photos directly on mobile or drag-and-drop images and PDFs on desktop.
- **Full Bill Details**: Record date, vendor/title, amount, currency (`INR`, `USD`, `EUR`, `GBP`, etc.), category, and notes.
- **Smart Date Move**: Editing a bill's date automatically moves its attached files into the new Google Drive date folder.
- **Interactive Dashboard & Date Explorer**: Monthly spending bar chart, category breakdown, Year → Month → Date folder tree, full-text search, filters, and CSV export.
- **Zero Backend / Privacy-First**: Connects straight from your browser to Google Drive using the least-privilege `drive.file` OAuth 2.0 scope.

## Deploying on Vercel

1. Push this repository to GitHub and import it at [vercel.com/new](https://vercel.com/new) (no build step required; `vercel.json` is preconfigured).
2. Add your live `https://<your-app>.vercel.app` URL under **Authorized JavaScript origins** in Google Cloud Console.
3. Open your live URL on desktop or phone, install as a PWA, and click **Sign in with Google Drive**.
