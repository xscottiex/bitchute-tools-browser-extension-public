(() => {
  'use strict';

  if (window.top !== window) return;

  const SOURCE = 'bitchute-mass-download';
  const IFRAME_TIMEOUT_MS = 15000;
  const HOOK_TIMEOUT_MS = 4000;
  const RESPONSE_TIMEOUT_MS = 15000;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function cleanError(err) {
    if (!err) return '';
    const message = typeof err === 'string' ? err : (err.message || String(err));
    return String(message).replace(/^Error:\s*/i, '').trim();
  }

  function findPlayerIframe() {
    return (
      document.querySelector('iframe[id^="iframe_"]') ||
      document.querySelector('iframe[src*="/api/beta9/embed/"]') ||
      document.querySelector('iframe[src*="/embed/"]')
    );
  }

  async function waitForIframe(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const iframe = findPlayerIframe();
      if (iframe && iframe.contentWindow && iframe.contentDocument) return iframe;
      await sleep(200);
    }
    throw new Error('The video player did not load on this page.');
  }

  async function waitForEmbedHook(iframe, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const doc = iframe.contentDocument;
        if (doc && doc.documentElement && doc.documentElement.hasAttribute('data-bc-dl-hook')) {
          return true;
        }
      } catch (_) {}
      await sleep(100);
    }
    return false;
  }

  function parseMediaFromDocument(doc) {
    if (!doc) return null;

    try {
      const scripts = doc.querySelectorAll('script');
      for (const script of scripts) {
        const text = script.textContent || '';
        const match = text.match(/(?:var\s+)?media_url\s*=\s*['"]([^'"]+)['"]/);
        if (match && match[1]) return match[1];
      }
    } catch (_) {}

    try {
      const html = doc.documentElement ? doc.documentElement.innerHTML : '';
      const match = html.match(/media_url\s*=\s*['"]([^'"]+)['"]/);
      if (match && match[1]) return match[1];
    } catch (_) {}

    try {
      const video = doc.querySelector('video');
      if (video) {
        if (video.currentSrc) return video.currentSrc;
        if (video.src) return video.src;
        const source = video.querySelector('source[src]');
        if (source) return source.src || source.getAttribute('src');
      }
    } catch (_) {}

    return null;
  }

  async function waitForFallbackMediaUrl(iframe, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let url = null;
    while (Date.now() < deadline) {
      try {
        url = parseMediaFromDocument(iframe.contentDocument);
      } catch (_) {}
      if (url) return url;
      await sleep(200);
    }
    return null;
  }

  async function askEmbedForDownload(iframe) {
    const requestId = `bc-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    return new Promise((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
      };

      const finish = (error, mediaUrl) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(mediaUrl);
      };

      const onMessage = (event) => {
        if (event.source !== iframe.contentWindow) return;
        const data = event.data;
        if (!data || data.source !== SOURCE || data.type !== 'RESULT') return;
        if (data.requestId !== requestId) return;
        if (data.ok && data.mediaUrl) {
          finish(null, data.mediaUrl);
        } else {
          finish(new Error(data.error || 'The player download button did not return a link.'));
        }
      };

      const timer = setTimeout(() => {
        finish(new Error('Timed out waiting for the player download button.'));
      }, RESPONSE_TIMEOUT_MS);

      window.addEventListener('message', onMessage);

      try {
        iframe.contentWindow.postMessage(
          { source: SOURCE, type: 'CLICK_DOWNLOAD', requestId },
          window.location.origin
        );
      } catch (err) {
        finish(err);
      }
    });
  }

  async function requestMediaUrl() {
    const iframe = await waitForIframe(IFRAME_TIMEOUT_MS);
    const hookReady = await waitForEmbedHook(iframe, HOOK_TIMEOUT_MS);

    if (!hookReady) {
      const fallback = await waitForFallbackMediaUrl(iframe, 8000);
      if (fallback) return fallback;
      throw new Error('The player download button could not be reached.');
    }

    try {
      return await askEmbedForDownload(iframe);
    } catch (err) {
      const fallback = await waitForFallbackMediaUrl(iframe, 1500);
      if (fallback) return fallback;
      throw err;
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== 'BC_REQUEST_MEDIA_URL') return;

    requestMediaUrl()
      .then((mediaUrl) => sendResponse({ ok: true, mediaUrl }))
      .catch((err) => sendResponse({ ok: false, error: cleanError(err) }));

    return true;
  });
})();
