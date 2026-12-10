# Instagram Downloader 1.0.7 — fixed offline build

Original ID: `iclfkbamijaanemcmoaahfkhfbpmmdhj`
Fixed copy: this folder (load it unpacked, manifest.json is at the root).

## What was wrong

1. **Extension is delisted from the Chrome Web Store.** Chrome's own metadata for the
   installed copy says `is-live: false, violation-type: 3`. It no longer receives updates,
   which is why Instagram changes broke it and nothing got patched upstream.
2. **Download handoff is broken under Manifest V3.** The content script fetched the media
   into a `blob:` URL (origin = instagram.com) and sent only that URL to the background
   service worker (origin = chrome-extension://). The service worker cannot resolve a
   blob URL belonging to another origin, so `chrome.downloads.download` failed even though
   the button click succeeded.
3. **The progress fetch could kill the download before it started.** `fetch()` from the
   page to `*.cdninstagram.com` is CORS-sensitive; when it throws, `downloadSingle`
   aborted before ever calling the download path.
4. **The fallback API was dead.** The secondary lookup used the 2019 `query_hash`
   `477b65a610463740ccdb83135b2014db`, which Instagram retired long ago. When the primary
   `/api/v1/media/{id}/info/` call failed, the extension had no working fallback.
5. **Remote dependencies.** First install opened `imagetranslator.com`, uninstall pinged
   the same server, and the popup linked to promo sites. Nothing in that is needed to
   download, and the `update_url` kept the delisted copy in Chrome's repair loop.

## What was changed

- `manifest.json` — removed `update_url`. The `key` is kept, so the extension ID stays
  `iclfkbamijaanemcmoaahfkhfbpmmdhj` and Chrome treats it as the same extension.
- `background.js` — download handler accepts a real `url` (and `dataUrl`) in addition to
  `blobUrl`; install/uninstall remote calls removed.
- `content-scripts/dom.js`:
  - downloads now send the **CDN media URL** straight to `chrome.downloads.download`
    (no cross-origin blob handoff; keeps subfolder + filename behaviour);
  - the progress fetch is best-effort — a CORS failure no longer blocks the download;
  - added a **DOM fallback**: if both API lookups fail, the extension uses the media URL
    already present on the page (`<video src>` / highest-resolution `<img src>` inside the
    open post), so single photo / video / reel downloads still work.
- `chunks/popup-*.js` — promo outbound links redirected to instagram.com.

All JS was syntax-checked with `node --check` after patching. Everything the extension
needs is inside this folder; at runtime it only talks to instagram.com / cdninstagram.com.

## Update 2 — the click-time crash

The first fallback block assigned to an undeclared variable (`$igdlFB`) inside
`"use strict"` code. That throws `ReferenceError` the instant both API lookups fail —
button shows, click errors, nothing downloads. Proven with a VM harness:

```
old form -> ReferenceError: $igdlFB is not defined
new form -> falls through to a real error, or returns the media URL
```

Fixed and re-verified by slicing the shipped block out of `dom.js` and running it with
mocked DOM: image post → highest-res `src` returned, reel → `<video src>` returned,
empty page → clean miss. The fallback now:

- scopes to the **clicked post** (`article` captured by a document capture listener, so
  carousel slides/feed/modal all resolve to the right element, not some other post),
- uses `currentSrc` (so `srcset` picks the largest rendition),
- skips `blob:` / `data:` / avatars,
- logs `[IGDL] dom-fallback hit|miss`.

Diagnostics added: `[IGDL]` console lines for auth presence, media-info HTTP status,
chosen download URL; the failure toast now prints the HTTP status, e.g.
`无法获取媒体信息 (HTTP 403)`.

## Update 5 — 1.2.0: JPEG & MP4 only, posted date in the filename

**Format is forced, not requested.** Instagram's CDN ignores `Accept: image/jpeg` and
returns WebP for the original URL (verified: every Accept variant came back
`image/webp`, 84,430 bytes). Rewriting `stp=` to a jpg variant returns **403** on the signed
URL. So the worker now decodes the image and re-encodes it to real JPEG at quality 0.95
(`OffscreenCanvas` + `createImageBitmap`, preserving full pixel dimensions). Video is left
as the served `.mp4`. Result: only `.jpg` and `.mp4` ever land on disk.

`host_permissions` gained `*://*.fbcdn.net/*` so the worker can fetch the media bytes
(previously only `cdninstagram.com` was allowed, and every media URL is `*.fbcdn.net`).

**Filename** is now `username_YYYY-MM-DD_mediaId[_n].jpg|mp4`:

```
Instagram\sample_user\sample_user_2026-12-08_4047473905007716693.jpg
Instagram\sample_user\sample_user_2026-07-26_3949757681971816165.mp4
```

The date comes from the media id (Instagram encodes the post time in the high bits:
`(id >> 23) + 1314220021721` ms), accurate to ~2 minutes. That covers grid thumbnails,
which carry no `taken_at`. When `taken_at` is present the id value still wins because it is
never the "now" placeholder the DOM fallback used to inject.

**Photo permalinks now have a button.** `/p/…/` pages had none (logged out), so the only
way to get a photo was the profile grid — and the grid only loads 480×640 thumbnails. A
floating control now appears on any `/p/`, `/reel/`, `/tv/` page; on a photo permalink the
page's own JSON carries the 14 candidates, so the cache resolves the uncapped original and
the worker writes it as JPEG at 1440×1920.

Verified (real Chromium, logged out):

| Path | File | Bytes | Verified |
|---|---|---|---|
| Photo permalink float | `sample_user_2026-12-08_…jpg` | 437,425 | JPEG **1440×1920** |
| Reel float | `sample_user_2026-07-26_….mp4` | 6,210,686 | MP4, complete |
| Profile grid post | `sample_user_2026-12-08_…_1.jpg` | 55,210 | JPEG 480×640 *(grid only loads thumbnails)* |

## Update 4 — 1.1.0: always the highest rendition Instagram serves

The old ranker only compared `width * height`, and Instagram frequently strips those fields
from the payload (the photo post's candidates carried **only** `url`). With every score at 0,
`pickBig` fell through to array order — right by luck, wrong by design.

1.1.0 ranks on three signals, strongest first:

1. declared `width * height` (when present),
2. `bandwidth` / `bitrate` (video),
3. the size cap encoded in the URL itself — `stp=…_p1080x1080`, `…_s750x750` → that number;
   **no `stp` at all (or a bare `e15_tt6` with no cap) → the uncapped original upload.**

The uncapped original scores `Number.MAX_SAFE_INTEGER`, so it wins in any array position.
Unit-tested with the original first / last / middle and against duplicate URLs
(`test_rank.js`), plus a live sequential download (`seq_test.js`):

| Path | Extension chose | Runner-up in the same payload |
|---|---|---|
| Photo post `/p/` | **original, no cap — 1440×1920 (2,764,800 px²)** | `p1080x1080` — 1080×1440 (1,555,200 px²) |
| Reel `/reel/` | one file — all 3 `video_versions` share the same URL; 6,210,686-byte MP4 | identical |

Signed CDN URLs cannot be upgraded by rewriting `stp` (every rewrite returns 403), so the
original is genuinely the ceiling Instagram exposes. The extension now always lands on it.

## Update 3 — 1.0.9: media comes from the page, not from a dead API

Instagram killed the private media endpoint (`/api/v1/media/<id>/info/` answers 401 even
with the planted app-id header). Everything that mattered therefore has to come from what
the page already knows. 1.0.9 does that.

**Capture layer (`content-scripts/parse.js`, MAIN world at `document_start`).** Runs in the
page's own JS context, so it sees the page's own traffic. It:

- wraps `fetch` and `XMLHttpRequest` and absorbs any response containing
  `video_versions` / `image_versions2` / `carousel_media`,
- scans every server-rendered `<script type="application/json">` (deep walk, depth 40 —
  Instagram nests the media object inside `ScheduledServerJS`/`__bbox`),
- indexes the result by media id **and** shortcode, keeping the newest record,
- answers `IGDL_MEDIA_REQ` over `postMessage` with the real CDN URL and extension.

The content script sends that request **before** any network call
(`[IGDL] media-cache hit` in the console). This is why reels work now: a reel's `<video>`
only exposes `blob:`, which nothing outside the page can fetch — but the page's own
response carries the signed `instagram.f*.fbcdn.net/...mp4` URL.

**Resolver.** Order is: page cache → DOM of the clicked element (`currentSrc`, so `srcset`
picks the largest rendition) → permalink fetch → `og:image`. Failure toast now prints the
real reason instead of silence, and errors are no longer swallowed.

**Reels get a button.** Permalink reel pages expose no React id, so the old injector never
fired. There is now a small floating control (bottom-left, `#igdl-reel-float`) on any page
with a `<video>`; it resolves through the same cache.

**Profile grid bug.** The injector was attaching "post download" buttons to **story
highlight covers** (they carry an `__igdl_id` too), so a click had no post to resolve and
fell back to the profile avatar. Now only `a[href*="/p/"]` and `a[href*="/reel/"]` get
buttons, and header avatars are never picked as media.

Verified in a real Chromium against `https://www.instagram.com/sample_user/` and its
reel permalink (logged out — hardest case):

| Test | Result |
|---|---|
| Profile grid post button | real post image, 360x640, 33 KB (previously 4 KB avatar) |
| Reel permalink float button | full MP4, 6,210,686 bytes, `state: complete` |
| `chrome.downloads` from the MV3 worker | `complete`, `danger: safe`, subfolder honoured |
| `prompt_for_download = true` | no effect — `saveAs:false` still writes silently |

## Install (30 seconds)

1. `chrome://extensions`
2. Remove the old **Instagram Downloader** entry (store copy, same ID — cannot coexist).
3. Toggle **Developer mode** (top right) ON.
4. **Load unpacked** → select `G:\Downloads\InstagramDownloader-1.0.7-offline`
   (the folder that directly contains `manifest.json`).
5. Open instagram.com, log in, reload the tab.

The untouched original store files are still at
`G:\Downloads\iclfkbamijaanemcmoaahfkhfbpmmdhj\1.0.7_0` if you want to compare.

## Test

- Open a post with a photo → button appears on the post → click → file lands in
  `Downloads\Instagram\<username>\`.
- Open a reel/video → same.
- Open a carousel → all slides.
- Profile page → "download all" uses the API; if Instagram rate-limits (HTTP 429),
  wait a minute and retry — that is server-side, not the extension.

## Honest limit

The code-level failures are fixed and cannot fail the way they used to. What still depends
on Instagram's private web API is metadata: carousel pagination, bulk profile downloads and
exact resolution selection. The single-post path has the DOM fallback so it degrades instead
of breaking. If Instagram changes its API auth (the `x-ig-www-claim` header), bulk features
would need another patch; single posts keep working through the page DOM.
