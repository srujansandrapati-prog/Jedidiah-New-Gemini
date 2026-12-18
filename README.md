# Jedidiah

**Jedidiah** is a zero-cost, offline-first daily companion, digital diary, and competitive exam preparation studio (GATE EE, UPSC ESE, TSPSC/TGPSC) built as plain ES modules with zero build-time bundler.

It unifies **Jonathan** (daily schedule, strict challenge alarms, book-style diary, unified media dock, Word & Prayer, English/Telugu UI, Smart Brain) and **Zoraph** (CBT mock exam simulator, two-prompt AI importer, dynamic marking, local WebP diagram cache, syllabus tree, mistake log, formula cards, and Chart.js analytics) on a single IndexedDB database (`jedidiah_v1`).

## Deploying on GitHub Pages
1. Push all files from this repository to your GitHub `main` branch.
2. Go to **Settings → Pages → Source** and choose **GitHub Actions**.
3. `.github/workflows/pages.yml` automatically runs `npm test`, vendors offline libraries, builds `www/`, and deploys the PWA.

## Building the Android APK (Capacitor 8)
1. Go to **Actions → Build Jedidiah Android APK → Run workflow**.
2. Download `jedidiah-debug-apk` from the workflow artifacts.
3. Package ID is kept as `com.srujan.jonathan` so existing Jonathan data migrates in place on first launch.

### Android Alarm Permissions
After installing the APK, grant:
- **Alarms & reminders** (Exact Alarms)
- **Notifications** & **Full-screen intent**
- **Battery → Unrestricted** (prevents background kills on Samsung devices)

## Optional: Zero-Download Offline MiniLM Semantic Search
Keyword search (Telugu-safe) works immediately. For zero-download offline semantic search:
1. Place quantized `Xenova/all-MiniLM-L6-v2` files under `models/Xenova/all-MiniLM-L6-v2/`.
2. Open **Diary → Unified Search → Load Local /models/ MiniLM & Index**.
*(Or tap **Download MiniLM Once & Index** while online to cache in browser storage.)*

## Optional: Firebase Cloud Sync (Zoraph Exam Data Only)
Cloud sync is **off by default**. Diary, media, diagrams, schedule, and alarms always stay local.
1. Deploy `firestore.rules` in Firebase Console (**Firestore Database → Rules**).
2. Paste your Firebase Web Config JSON in **Settings → Cloud Sync (Zoraph)** and sign in with Google.
3. For Android Google Sign-In, register your keystore SHA-1 for `com.srujan.jonathan` in Firebase Console and save `google-services.json` as the GitHub repository secret `GOOGLE_SERVICES_JSON`.
