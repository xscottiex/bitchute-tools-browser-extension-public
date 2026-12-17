(() => {
  'use strict';

  if (window.__bitchuteToolsDownloadHook) return;
  window.__bitchuteToolsDownloadHook = true;

  const SOURCE = 'bitchute-mass-download';
  const MEDIA_PATTERN = /\.(mp4|m3u8|webm|mkv|mov)(\?|#|$)/i;
  const BUTTON_SELECTORS = [
    '#player_one > div.vjs-control-bar > button.vjs-download-control',
    'button.vjs-download-control',
    '.vjs-download-control',
    '[class*="vjs-download"]'
  ];

  const originalOpen = window.open;
  let capture = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function resolveUrl(value) {
    if (value == null) return '';
    try {
      return new URL(String(value), window.location.href).href;
    } catch (_) {
      return '';
    }
  }

  function looksLikeMedia(value) {
    if (!value) return false;
    return MEDIA_PATTERN.test(value) || /\.mp4/i.test(value);
  }

  function stubWindow() {
    return {
      closed: false,
      focus() {},
      blur() {},
      close() {},
      location: { href: 'about:blank' }
    };
  }

  window.open = function (url) {
    if (capture) {
      const resolved = resolveUrl(url);
      if (resolved && looksLikeMedia(resolved)) {
        capture.url = resolved;
        return stubWindow();
      }
    }
    return originalOpen.apply(this, arguments);
  };

  function markHook() {
    try {
      if (document.documentElement) {
        document.documentElement.setAttribute('data-bc-dl-hook', '1');
      }
    } catch (_) {}
  }

  markHook();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', markHook, { once: true });
  }

  function findDownloadButton() {
    for (const selector of BUTTON_SELECTORS) {
      const element = document.querySelector(selector);
      if (element) return element;
    }
    return null;
  }

  async function waitForButton(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const button = findDownloadButton();
      if (button) return button;
      await sleep(150);
    }
    return null;
  }

  async function clickButtonAndCapture(button) {
    capture = { url: null };
    try {
      button.click();
      let deadline = Date.now() + 1500;
      while (!capture.url && Date.now() < deadline) {
        await sleep(50);
      }
      if (!capture.url) {
        const options = { bubbles: true, cancelable: true, view: window };
        button.dispatchEvent(new MouseEvent('mousedown', options));
        button.dispatchEvent(new MouseEvent('mouseup', options));
        button.click();
        deadline = Date.now() + 800;
        while (!capture.url && Date.now() < deadline) {
          await sleep(50);
        }
      }
      return capture.url || null;
    } finally {
      capture = null;
    }
  }

  function readMediaUrl() {
    try {
      if (typeof window.media_url === 'string' && window.media_url) {
        return resolveUrl(window.media_url);
      }
    } catch (_) {}

    try {
      const video = document.querySelector('#player_one video, video');
      if (video) {
        const src = video.currentSrc || video.src;
        if (src && looksLikeMedia(src)) return src;
        const source = video.querySelector('source[src]');
        if (source && source.src) return source.src;
      }
    } catch (_) {}

    return null;
  }

  function postResult(requestId, mediaUrl, error) {
    try {
      window.parent.postMessage(
        {
          source: SOURCE,
          type: 'RESULT',
          requestId,
          ok: Boolean(mediaUrl),
          mediaUrl: mediaUrl || null,
          error: error || null
        },
        window.location.origin
      );
    } catch (_) {}
  }

  async function handleRequest(requestId) {
    let mediaUrl = null;
    let error = '';

    try {
      const button = await waitForButton(10000);
      if (button) {
        mediaUrl = await clickButtonAndCapture(button);
      } else {
        error = 'The download button was not found in the player.';
      }

      if (!mediaUrl) {
        mediaUrl = readMediaUrl();
      }
      if (!mediaUrl && !error) {
        error = 'The player did not expose a download link.';
      }
    } catch (err) {
      error = (err && err.message) || String(err);
    }

    postResult(requestId, mediaUrl, error);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || data.source !== SOURCE || data.type !== 'CLICK_DOWNLOAD') return;
    handleRequest(data.requestId).catch((err) => {
      postResult(data.requestId, null, (err && err.message) || String(err));
    });
  });
})();
