# BitChute Tools — Extension Specification

## Overview

- **Product name:** BitChute Tools
- **Version:** 0.1.0
- **Type:** Chrome extension (Manifest V3)
- **Minimum Chrome version:** 111
- **Purpose:** Download videos from a BitChute channel in bulk.
- **Status:** Complete and loadable as an unpacked Chrome extension. Prepared for Chrome Web Store submission.
- **Affiliation:** Unofficial tool. Not affiliated with, endorsed by, or sponsored by BitChute.

## Problem it solves

If someone wants to save several videos from a BitChute channel, doing it by hand means opening each video page, finding the download button, saving the file, and repeating. BitChute Tools loads the channel's full public video list and processes a queue of selected videos automatically, one at a time.

Typical use cases:

- Backing up a channel the user follows.
- Saving videos for offline viewing.
- Archiving public channel content.
- Research or cataloguing.

## User experience

### Opening the extension

The extension has no popup. Clicking the toolbar icon opens (or focuses) a full extension page in a browser tab. The page has two tabs:

1. **Mass Download**
2. **Queue**

The interface supports light and dark mode based on the operating system setting.

### Mass Download tab

1. The user enters a channel name, channel slug, channel ID, or full BitChute channel URL.
2. The extension looks up the channel through BitChute's API.
3. It loads all public videos from the channel and displays:
   - channel name, avatar, channel link, video count, subscriber count;
   - a checkbox list of videos with thumbnail, title, duration, publish date, and view count;
   - select-all checkbox, title filter box, selected count;
   - delay-between-videos setting;
   - **Start download** button.
4. All loaded videos are selected by default. The user can deselect individual videos, select matching filtered results, or filter by title.
5. The list displays up to 400 video rows at once. If more match, a note tells the user to narrow the filter. Selecting all still applies to every matching loaded video, not only the rendered rows.

### Queue tab

The Queue tab shows:

- Queue title (channel name) and status text.
- Progress bar and text: finished items out of total items.
- Counts for total, waiting, active, done, failed, and cancelled.
- Current item message while a video page is being opened.
- Per-item rows with status badge and details (filename, error message, or waiting text).
- Buttons: **Pause**, **Resume**, **Cancel**, **Retry failed**, **Clear**, and **Open Downloads folder**.
- The Queue tab button shows a small badge with the number of pending or active items.

## Queue behavior

### Queue statuses

- `idle`
- `running`
- `paused`
- `completed`
- `cancelled`

### Item statuses

- `pending` — waiting to start
- `processing` — opening the video page and locating the player download button
- `downloading` — handed to Chrome's download manager
- `done` — Chrome reports the download completed
- `failed` — error or interrupted download
- `cancelled` — cancelled before handoff

### Processing flow for each video

1. The background service worker opens the BitChute video page in a hidden background tab.
2. It waits for the tab to finish loading.
3. A content script on the video page finds the player iframe.
4. It sends a message into the player iframe, which is handled by a main-world content script.
5. That script finds the player's own download button (`button.vjs-download-control`) and clicks it.
6. The player's download handler calls `window.open(media_url, "_blank")`. The content script temporarily wraps `window.open`, captures the media URL, and returns it to the background worker without opening a new tab.
7. If the button is missing or the click does not produce a URL, the extension falls back to reading `media_url` from the player page or the `<video>` source.
8. The background worker calls `chrome.downloads.download` with the direct MP4 URL and a filename: `<channel name>/<video title>.mp4`.
9. Chrome saves the file under the user's Downloads folder with conflict handling (`uniquify`), so duplicate titles get a suffix instead of overwriting.
10. The hidden video tab is closed and the next video starts after the configured delay.

### Controls and timing

- Default delay between videos: 1500 ms.
- Configurable delay range: 200–15000 ms.
- Videos are processed one at a time.
- Pause aborts the current video before handoff and returns it to pending.
- Cancel marks waiting and processing items cancelled and stops the queue. Files already handed to Chrome keep downloading.
- Retry failed resets failed items to pending and restarts the queue.
- Timeouts: 30 seconds for video tab load, 40 seconds for media URL retrieval.
- Per-item failures do not stop the queue.

### Persistence and recovery

- The queue is stored in `chrome.storage.local`.
- Queue state survives closing the extension tab and browser restarts.
- A one-minute alarm resumes a running queue if Chrome suspends the background service worker.
- On restart, the worker closes any stale hidden video tab and resets interrupted processing items to pending.

## File naming and limits

- Folder name: channel name, with invalid filename characters replaced and length limited.
- File name: video title, sanitized, truncated to 100 characters, with extension derived from the media URL (default `.mp4`).
- If a download call fails with the title-based name, the extension retries using the video ID.
- Maximum videos loaded per channel: 5000.
- Videos per API page: 20.

## Technical architecture

### Files in the extension package

- `manifest.json` — Manifest V3 definition.
- `background.js` — service worker: API calls, queue, tab handling, download handling, alarms.
- `content/video-page.js` — top-frame script on BitChute video pages; waits for the player iframe and coordinates with it.
- `content/embed-main.js` — runs in the page's main world inside the player iframe; clicks the download button and captures the media URL.
- `ui/dashboard.html` — extension dashboard markup.
- `ui/dashboard.css` — styles for light/dark mode.
- `ui/dashboard.js` — dashboard logic and rendering.
- `icons/icon16.png`, `icon32.png`, `icon48.png`, `icon128.png` — icons.
- `privacy-policy.html` — standalone privacy policy page to host online (not inside the extension zip).
- `extension-spec.md` — this document.

No frameworks, libraries, build tools, or package managers are used. Everything is plain HTML, CSS, and JavaScript.

### Manifest permissions

- `storage` — save queue, progress, and delay setting.
- `downloads` — save videos via Chrome download manager and open the Downloads folder.
- `tabs` — open/close hidden video tabs, check tab loading state, find/focus the dashboard tab.
- `alarms` — resume a running queue after service worker suspension.
- Host permission: `https://*.bitchute.com/*` — call BitChute API, run content scripts on video and player embed pages, download from BitChute media hosts.

### Content script injection

- `content/video-page.js`: matches `https://www.bitchute.com/video/*`, runs at `document_idle`.
- `content/embed-main.js`: matches:
  - `https://www.bitchute.com/api/beta9/embed/*`
  - `https://www.bitchute.com/api/beta9/selfembed/*`
  - `https://www.bitchute.com/embed/*`

  Runs at `document_start`, `all_frames: true`, `world: "MAIN"`.

### BitChute API and endpoints used

All requests are made directly from the user's browser to BitChute.

- Channel lookup:
  `POST https://api.bitchute.com/api/beta/channel`
  Body: `{ "channel_id": "<slug, ID, or query>" }`

- Channel name search fallback:
  `POST https://api.bitchute.com/api/beta/search2/channels/autocomplete`
  Body: `{ "query": "<text>", "offset": 0, "limit": 10 }`

- Channel video list:
  `POST https://api.bitchute.com/api/beta/channel/videos`
  Body: `{ "channel_id": "<resolved channel ID>", "offset": <number>, "limit": 20 }`
  Response contains `{ "videos": [...] }`.

- Video player iframe:
  `https://www.bitchute.com/api/beta9/embed/<videoId>?...`
  The embed page exposes `var media_url = 'https://...mp4'`.

- Download button class:
  `.vjs-download-control` inside the player control bar.
  The player plugin `nuevo` binds the click to a `downloadVideo` event; the page's player script responds by calling `window.open(media_url, "_blank")`.

### Message flow

- Dashboard → background: `FETCH_CHANNEL`, `START_DOWNLOADS`, `PAUSE_DOWNLOADS`, `RESUME_DOWNLOADS`, `CANCEL_DOWNLOADS`, `RETRY_FAILED`, `CLEAR_QUEUE`, `OPEN_DOWNLOAD_FOLDER`, `GET_QUEUE`.
- Background → video page content script: `BC_REQUEST_MEDIA_URL`.
- Video page content script ↔ player iframe main-world script via `window.postMessage`:
  - `{ source: "bitchute-mass-download", type: "CLICK_DOWNLOAD", requestId }`
  - `{ source: "bitchute-mass-download", type: "RESULT", requestId, ok, mediaUrl, error }`

### Branding and design

- Product name: **BitChute Tools**.
- UI accent color: red (`#e0362c` light / `#f04a3f` dark).
- Icon: red rounded square with a white play triangle.
- Dashboard header: “BitChute Tools” with subtitle “Bulk channel downloader”.
- Section tabs: “Mass Download” and “Queue”.
- Tone of UI text: short, plain English.
- Does not use the official BitChute logo or wordmark.

## Privacy and Chrome Web Store details

### Data handled

- The extension does not run developer servers and does not send data to the developer.
- No analytics, advertising, or tracking code.
- Local storage contains the queue: channel name/ID, selected video IDs, titles, URLs, durations, dates, download status, filenames, and errors.
- Reads tab URLs locally to find/focus the dashboard tab and close its own video tabs.
- Reads BitChute channel/video data and player page details to list and download videos.
- Passes video URLs to Chrome's download manager; does not upload files.
- Makes direct HTTPS requests to BitChute API and media servers; BitChute receives normal request information under its own privacy policy.

### Chrome Web Store privacy disclosures

Based on Chrome Web Store's User Data FAQ, the extension handles user data locally, so disclosures are required even without server collection:

- **Single purpose:** download videos from a BitChute channel in bulk by loading its public video list and triggering the video player's download button for each selected video.
- **Data categories to disclose:** Website content and Web history.
- **Data collection to developer:** none.
- **Remote code:** No; all code is in the package.
- **Certifications:** no selling/transferring data to third parties outside approved use cases; no unrelated use; no creditworthiness/lending use.
- **Privacy policy:** required. Draft page provided at `privacy-policy.html` with a placeholder contact email. Needs to be hosted at a public URL.

### Store publishing requirements

- Chrome Web Store developer account and one-time $5 registration fee.
- Zip package with `manifest.json` at archive root (`bitchute-tools-0.1.0.zip`).
- Store listing: name, short description, detailed description, category, language, at least one 1280×800 or 640×400 screenshot.
- Optional promo tile: 440×280.
- 128×128 icon already included.
- Trademark caution: describe as an unofficial tool and avoid official BitChute branding/logo without permission.

### Logging/analytics position

No tracking is implemented. If analytics are added later, Chrome Web Store policy allows analytics/performance data only when reasonably necessary to maintain, secure, or measure reliability, with clear disclosure and minimal collection. Collecting channel names or video titles people download is browsing/website content data and would be hard to justify as necessary. Analytics should avoid channel/video identifiers and require policy and privacy-policy updates.

## Limitations

- Only public videos returned by BitChute's channel API are listed.
- Live streams may fail because the player does not expose a normal MP4 download.
- Does not bypass logins, paywalls, restrictions, or geographic blocks.
- Downloads are handled by Chrome's normal download manager; the extension does not resume partial files itself.
- No Firefox or other browser builds.
- No bulk editing of filenames or formats.
- Max 5000 videos loaded per channel.
- Only one queue runs at a time.

## Validation performed

- BitChute channel lookup, autocomplete, and channel videos API endpoints checked with live requests.
- Channel video pagination and response shape confirmed.
- Player embed HTML, `player.js`, and `nuevo.min.js` inspected to confirm the download button class and click behavior.
- Media CDN URL tested with a range request; returned HTTP 206 with `video/mp4`.
- Background logic tested with mocked Node harnesses: channel lookup, pagination, deduplication, filename sanitization, and queue lifecycle (start, download handoff, pause, cancel, clear).
- All JavaScript files passed `node --check`.
- Manifest references and dashboard element IDs checked.
- No Chromium binary was available in the build environment, so no automated browser smoke test was run. The extension is ready to load via `chrome://extensions` → Developer mode → Load unpacked.
