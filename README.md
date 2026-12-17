# BitChute Tools

A Chrome extension (Manifest V3) that downloads all videos from a BitChute channel.

Click the toolbar icon to open the extension in a tab. The **Mass Download** tab lets you enter a channel name, slug, ID, or channel URL. The extension looks up the channel through BitChute's API, loads its video list, and lets you pick which videos to download. The **Queue** tab shows progress and has pause, resume, cancel, retry failed, and clear controls.

## Install (unpacked)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose this folder.
4. Pin **BitChute Tools** to the toolbar if you want quick access.

Chrome 111 or newer is needed.

## How a download works

For each selected video, the extension:

1. Opens the video page in a background tab.
2. Waits for the player iframe to load.
3. Clicks the player's own download button and catches the video URL that the button would open.
4. Hands that URL to Chrome's download manager and saves it under a folder named after the channel (`Downloads/<channel>/<video title>.mp4`).
5. Closes the background tab and moves to the next video.

Videos are processed one at a time. The default pause between videos is 1500 ms; you can change it in the Mass Download tab (200–15000 ms).

## Channel lookup

The extension calls these BitChute endpoints:

- `POST https://api.bitchute.com/api/beta/channel` to resolve a channel slug or ID.
- `POST https://api.bitchute.com/api/beta/search2/channels/autocomplete` to find a channel by display name.
- `POST https://api.bitchute.com/api/beta/channel/videos` to page through the channel's videos (20 per request).

The full list is loaded before you start, up to 5000 videos.

## Files

- `manifest.json` — extension manifest.
- `background.js` — channel lookups, download queue, and tab/download handling.
- `content/video-page.js` — runs on the video page and talks to the player iframe.
- `content/embed-main.js` — runs inside the player iframe, clicks the download button, and captures the media URL.
- `ui/dashboard.html`, `ui/dashboard.css`, `ui/dashboard.js` — the Mass Download and Queue interface.
- `icons/` — extension icons.

## Notes

- The queue is saved in `chrome.storage.local`, so it keeps going if you close the extension tab. If Chrome suspends the service worker while a queue is running, a one-minute alarm brings it back.
- Pause stops the queue before the next video. Cancel also stops the queue; files that were already passed to Chrome keep downloading.
- Live streams do not expose a normal MP4 download, so they may fail with an error in the queue.
- The extension needs access to `*.bitchute.com` to call the API and run the player scripts. It only injects content scripts on video pages and player embed pages.
