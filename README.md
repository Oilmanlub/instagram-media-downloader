<div align="center">

<img src="icon/128.png" alt="Instagram Media Downloader" width="96" height="96" />

<h1>Instagram Media Downloader</h1>

<p>
  <a href="#installation-unpacked"><img src="https://img.shields.io/badge/Chrome-Manifest%20V3-111111?style=flat&logo=googlechrome&logoColor=white" alt="Manifest V3" /></a>
  <a href="https://github.com/Oilmanlub/instagram-media-downloader/releases/latest"><img src="https://img.shields.io/github/v/release/Oilmanlub/instagram-media-downloader?label=release&color=1f6feb&style=flat" alt="Latest Release" /></a>
  <a href="https://github.com/Oilmanlub/instagram-media-downloader/actions/workflows/check.yml"><img src="https://img.shields.io/github/actions/workflow/status/Oilmanlub/instagram-media-downloader/check.yml?branch=main&logo=github&label=CI&style=flat" alt="CI Status" /></a>
  <a href="https://github.com/Oilmanlub/instagram-media-downloader/releases"><img src="https://img.shields.io/github/downloads/Oilmanlub/instagram-media-downloader/total?label=downloads&color=2ea44f&style=flat" alt="Downloads" /></a>
  <a href="https://github.com/Oilmanlub/instagram-media-downloader"><img src="https://img.shields.io/github/repo-size/Oilmanlub/instagram-media-downloader?label=size&color=444d56&style=flat" alt="Repo Size" /></a>
  <a href="#architecture"><img src="https://img.shields.io/badge/documentation-architecture-111111?style=flat" alt="Architecture Docs" /></a>
  <a href="#configuration--template-tags"><img src="https://img.shields.io/badge/documentation-tags-111111?style=flat" alt="Template Tags Docs" /></a>
  <a href="#installation-unpacked"><img src="https://img.shields.io/badge/documentation-install-111111?style=flat" alt="Install Docs" /></a>
  <a href="#credits"><img src="https://img.shields.io/badge/credits-napx-0b0e14?style=flat" alt="Credits to napx" /></a>
  <a href="#disclaimer"><img src="https://img.shields.io/badge/purpose-educational%20only-d97706?style=flat" alt="Educational Purpose Only" /></a>
</p>

<p>
  A self-contained, offline-ready Manifest V3 Chrome extension for downloading full-resolution Instagram photos, reels, carousels, stories, and full user profiles — with customizable folder/filename templates, optional single-file ZIP bundling, media-type filtering, and disk-verified duplicate skipping.
</p>

</div>

> Zero remote telemetry, zero external promo dependencies, and full compatibility when logged in or browsing public profiles.

> [!IMPORTANT]
> **Educational Purpose Only:** This repository is published strictly for educational and research purposes (demonstrating Chrome Manifest V3 architecture, DOM/network inspection, `OffscreenCanvas` transcoding, and client-side ZIP packaging). Please respect Instagram's Terms of Service, creator copyrights, and applicable laws. See the [Disclaimer](#disclaimer) below.

---

## Features

- **Highest-Resolution Media Resolution**: Ranks candidates across declared pixel dimensions, video bitrate/bandwidth, and Instagram CDN `stp=` size-cap parameters (`No stp` → uncapped original).
- **One-Click Profile `Download All`**:
  - Supports authenticated pagination with randomized jittered delays and automatic `HTTP 429` exponential backoff, with automatic fallback to virtualized profile-grid scrolling + network capture when unauthenticated or rate-limited.
  - Configurable **Max Posts (Download All)** cap (`Unlimited`, `25`, `50`, `100`, `250`) and **Rate Limit / Speed** selector (`Fast`, `Balanced`, `Safe / Slow`) in the popup to keep bulk downloads bounded and reduce rate-limit risk.
  - Live progress counter with one-click cancellation and multi-item bottom-right progress bar.
  - Preserves profile folder ownership on collaborative posts (`folderUser`) so all items from a profile stay grouped under that profile's directory.
- **Customizable Download Folder & Filename Templates**:
  - Tag-driven or plain custom paths inside Chrome's Downloads directory (`{username}`, `{date}`, `{year}`, `{month}`, `{day}`, `{id}`, `{index}`, `{type}`, `{ext}`).
  - Real-time resolved path preview directly inside the popup settings panel.
- **Optional Single-File & Chunked ZIP Bundling (`Download All as ZIP`)**:
  - Streams fetched media through a Chrome `offscreen` document (`offscreen.js`) with 4-way concurrency, automatic filename deduplication, and CRC-32 STORE ZIP generation — automatically splitting huge batches (`> 100` items or `> 200 MB`) into `_part1.zip`, `_part2.zip`, ... to prevent browser memory spikes.
- **Disk- & ZIP-Verified Duplicate Skipping (`Skip already downloaded`)**:
  - Queries `chrome.downloads` history, validates actual presence on disk via `file:///` verification when file access is permitted, checks existing `.zip` Central Directory entries even if local extension cache was cleared, and extracts Instagram numeric media IDs from both index records and saved filenames.
- **True Format Normalization**:
  - Converts WebP/AVIF/PNG responses disguised under `.jpg` CDN URLs into real `.jpg` files via `OffscreenCanvas` (while preserving native `image/jpeg` uploads untouched); saves videos natively as `.mp4`.
- **Save As & Filename Protection (`onDeterminingFilename`)**:
  - Hooks `chrome.downloads.onDeterminingFilename` so custom formatted names are retained even if Chrome's *"Ask where to save each file before downloading"* setting is enabled, and stops batch flooding immediately if the user cancels a Save As dialog.
- **Floating & Embedded Page Controls**:
  - Hover or persistent overlay buttons on feed posts, modals, carousels, profile grid tiles, stories, and a floating bottom-left downloader (`#igdl-reel-float`) for `/reel/`, `/reels/`, `/p/`, and `/tv/` pages.

## Credits

- Built and maintained with credits to **napx**.

---

## Screenshots

### Popup Settings & Live Path Preview

<p align="center">
  <img src="docs/images/popup-settings.png" alt="Extension Popup Settings UI" width="380" />
</p>

### Profile `Download All` & Grid Hover Controls

![Profile Download All and Post Grid Button](docs/images/profile-download-all.jpg)

### Floating Reel & Permalink Downloader

![Floating Reel Downloader Button](docs/images/reel-downloader.jpg)

---

## Architecture

```mermaid
flowchart TB
  subgraph Page["Instagram Tab"]
    P["content-scripts/parse.js<br/>(MAIN world, document_start)"]
    D["content-scripts/dom.js<br/>(ISOLATED world UI & Orchestrator)"]
    P -- "window.postMessage<br/>(IGDL_MEDIA_REQ / RES)" --> D
  end

  subgraph Extension["Extension Background & Workers"]
    BG["background.js<br/>(MV3 Service Worker)"]
    OFF["offscreen.html / offscreen.js<br/>(Concurrent Fetch + CRC-32 ZIP Builder)"]
    POP["popup.html / chunks/popup-lcpojFKI.js<br/>(Vue 3 + Element Plus Settings UI)"]
  end

  subgraph Chrome["Chrome Downloads & Storage"]
    DL["chrome.downloads<br/>(onDeterminingFilename / search / onChanged)"]
    ST["chrome.storage<br/>(sync: downloadSettings, local: igdl_dl_map)"]
    FS["Disk (Downloads/...)"]
  end

  POP <-- "Read / Save Config" --> ST
  D -- "DOWNLOAD_FILE / GET_EXISTING_IDS" --> BG
  D -- "Port: igdl-zip" --> BG
  BG -- "Port: igdl-offscreen-zip" --> OFF
  OFF -- "blob: URL" --> BG
  BG -- "downloads.download + suggest()" --> DL
  DL --> FS
  BG -- "fileExists() + scanZipIds()" --> FS
```

### Component Breakdown

| File | Role |
|---|---|
| [manifest.json](manifest.json) | MV3 manifest (`downloads`, `storage`, `offscreen`, `tabs`, `activeTab`, `file:///*` + Instagram/CDN host permissions) |
| [content-scripts/parse.js](content-scripts/parse.js) | Runs in `MAIN` world at `document_start`; intercepts `fetch` / `XMLHttpRequest` and `<script type="application/json">` payloads, indexes media by `pk` and `shortcode`, extracts `__reactFiber$` IDs, and answers `IGDL_MEDIA_REQ` queries |
| [content-scripts/dom.js](content-scripts/dom.js) | Injects UI buttons across feed, carousel, modal, profile header/grid, stories, and reels; orchestrates batch collection, filtering, tag interpolation, progress display, and IPC with background |
| [background.js](background.js) | Manages `chrome.downloads.download`, preserves filenames via `onDeterminingFilename`, normalizes non-JPEG images with `OffscreenCanvas`, verifies on-disk files & ZIP Central Directories for `GET_EXISTING_IDS`, and proxies streaming ZIP jobs |
| [offscreen.html](offscreen.html) / [offscreen.js](offscreen.js) | Runs concurrent media fetches (`AbortSignal.timeout(25000)`), image transcoding (`createImageBitmap` → JPEG), CRC-32 calculation, STORE ZIP packaging, and blob URL creation |
| [popup.html](popup.html) / [chunks/popup-lcpojFKI.js](chunks/popup-lcpojFKI.js) | Settings UI with preset tag chips, real-time path preview, cache reset, and Chrome Save As prompt detection banner |

---

## Configuration & Template Tags

### Folder Path Tags (`Download Folder`)

- `{username}` — Profile or post username (`sample_user`)
- `{date}` — Post date (`YYYY-MM-DD`)
- `{year}` / `{month}` — Post year / two-digit month (`2026`, `12`)
- `{type}` — Media type (`image` or `video`)

### Filename Tags (`Filename Format`)

| Tag | Example Value | Notes |
|---|---|---|
| `{username}` | `sample_user` | Post owner or profile handle |
| `{date}` | `2026-12-08` | Extracted from numeric Instagram snowflake `pk` (`(pk >> 23) + 1314220021721`) or `taken_at` |
| `{year}` | `2026` | 4-digit year |
| `{month}` | `12` | 2-digit month |
| `{day}` | `08` | 2-digit day |
| `{id}` | `4047473905007716693` | Normalized Instagram numeric media ID / shortcode |
| `{index}` | `1` | Item index in batch/carousel (automatically omitted cleanly when absent) |
| `{type}` | `image` / `video` | Detected media kind |
| `{ext}` | `jpg` / `mp4` | Appended automatically if omitted |

### Popup Options

- **Always show buttons on images/videos**: Keeps overlay controls permanently visible instead of hover-only.
- **Enable Subfolders / Subfolder Mode**: Organize under `By Username`, `By Date`, `By Media Type`, or `None`.
- **Download All Media Type**: Download `All (Photos & Videos)`, `Photos only`, or `Videos only`.
- **Skip already downloaded (Download All)**: Skips any media ID already present in completed downloads or `.zip` archives under the target folder (`Clear cache` resets the local index while still preserving on-disk ZIP scanning).
- **Download All as ZIP**: Bundles multi-item batch downloads into `<username>_<date>.zip`.

---

## Installation (Unpacked)

1. Download **`instagram-media-downloader-v1.3.0.zip`** from the [Latest Release](https://github.com/Oilmanlub/instagram-media-downloader/releases/latest) and extract it (or clone this repository).
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the extracted folder (containing `manifest.json`).
5. **Recommended Chrome setting** for silent automatic subfolders:
   - Open `chrome://settings/downloads` and turn **OFF** *"Ask where to save each file before downloading"*.
   - *(Optional, for strict disk-existence checks against deleted files)*: Open extension **Details** in `chrome://extensions` and enable **"Allow access to file URLs"**.

---

## Troubleshooting

- **Chrome opens a Save As dialog for every download (`prompt_for_download`):**
  Turn **OFF** *"Ask where to save each file before downloading"* in `chrome://settings/downloads` (or click **Fix in Chrome Settings** directly from the extension's popup warning banner, or enable **Download All as ZIP** to get a single prompt).
- **`[IGDL] Extension reloaded — refresh this Instagram tab (F5) and retry`:**
  Whenever you reload the unpacked extension in `chrome://extensions`, refresh any open Instagram tabs so content scripts reconnect to the new service worker.
- **Rate limits (`HTTP 429`):**
  On very large profiles, Instagram may temporarily throttle scroll/API pagination; wait briefly and retry with **Skip already downloaded** enabled to resume without re-downloading existing files.

---

## Development Notes

All core scripts are plain runtime JS (`background.js`, `offscreen.js`, `content-scripts/parse.js`, `content-scripts/dom.js`) with no mandatory build step required to modify logic and reload unpacked in Chrome:

```powershell
# Quick syntax validation across all JavaScript files
foreach ($f in @("background.js","offscreen.js","content-scripts/dom.js","content-scripts/parse.js","chunks/popup-lcpojFKI.js","tests/run-all.test.mjs")) {
  node --check $f
  if ($LASTEXITCODE -ne 0) { exit 1 }
}

# Run the automated test suite (Node.js 18+)
node --test tests/run-all.test.mjs
```

---

## Disclaimer

- This project is intended **strictly for educational, learning, and personal research purposes** (such as studying Chrome Manifest V3 extension architecture, content script isolation, `OffscreenCanvas` image processing, and client-side ZIP creation).
- It is **not affiliated with, endorsed by, or connected to Instagram or Meta Platforms, Inc.** in any way.
- Using automated or bulk-downloading tools on Instagram may conflict with Instagram's Terms of Service and can trigger rate limits (`HTTP 429`) or account restrictions if misused.
- You are solely responsible for how you use this code and for respecting content creators' intellectual property, privacy, and copyright laws. Do not redistribute or use downloaded media without the owner's permission.
