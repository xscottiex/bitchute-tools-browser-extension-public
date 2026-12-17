'use strict';

const API_BASE = 'https://api.bitchute.com/api/beta';
const PAGE_LIMIT = 20;
const MAX_VIDEOS = 5000;
const QUEUE_KEY = 'downloadQueue';
const DASHBOARD_PATH = 'ui/dashboard.html';
const PUMP_ALARM = 'bitchute-tools-pump';
const DEFAULT_DELAY_MS = 1500;
const MIN_DELAY_MS = 200;
const MAX_DELAY_MS = 15000;
const TAB_LOAD_TIMEOUT_MS = 30000;
const MEDIA_TIMEOUT_MS = 40000;

let queueState = null;
let pumping = false;
let nextTimer = null;

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ ok: false, error: cleanError(err) }));
  return true;
});

async function handleMessage(message) {
  switch (message && message.type) {
    case 'FETCH_CHANNEL':
      return fetchChannelAndVideos(message.input);
    case 'START_DOWNLOADS':
      return startDownloads(message);
    case 'PAUSE_DOWNLOADS':
      return pauseDownloads();
    case 'RESUME_DOWNLOADS':
      return resumeDownloads();
    case 'CANCEL_DOWNLOADS':
      return cancelDownloads();
    case 'RETRY_FAILED':
      return retryFailed();
    case 'CLEAR_QUEUE':
      return clearQueue();
    case 'OPEN_DOWNLOAD_FOLDER':
      chrome.downloads.showDefaultFolder();
      return { ok: true };
    case 'GET_QUEUE': {
      const queue = await loadQueue();
      return { ok: true, queue };
    }
    default:
      return { ok: false, error: 'Unknown request.' };
  }
}

// ---------------------------------------------------------------------------
// Toolbar action
// ---------------------------------------------------------------------------

chrome.action.onClicked.addListener(() => {
  openDashboard().catch(() => {});
});

async function openDashboard() {
  const url = chrome.runtime.getURL(DASHBOARD_PATH);
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((tab) => tab.url === url);
  if (existing && existing.id != null) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId != null) {
      try {
        await chrome.windows.update(existing.windowId, { focused: true });
      } catch (_) {}
    }
    return;
  }
  await chrome.tabs.create({ url });
}

// ---------------------------------------------------------------------------
// BitChute API
// ---------------------------------------------------------------------------

async function bitchutePost(path, body) {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });

  let data = null;
  try {
    data = await response.json();
  } catch (_) {}

  const apiError = data && Array.isArray(data.errors) && data.errors.length
    ? (data.errors[0] && data.errors[0].message)
    : '';
  if (!response.ok) {
    throw new Error(apiError || `BitChute returned HTTP ${response.status}.`);
  }
  if (apiError) {
    throw new Error(apiError);
  }
  return data;
}

async function apiChannel(channelId) {
  try {
    const data = await bitchutePost('/channel', { channel_id: channelId });
    return data && data.channel_id ? data : null;
  } catch (err) {
    const message = cleanError(err);
    if (/not found|unable to locate/i.test(message)) return null;
    throw err;
  }
}

async function searchChannels(query) {
  try {
    const data = await bitchutePost('/search2/channels/autocomplete', {
      query,
      offset: 0,
      limit: 10
    });
    return Array.isArray(data) ? data : [];
  } catch (_) {
    return [];
  }
}

function normalizeChannelQuery(input) {
  let value = String(input == null ? '' : input).trim();
  if (!value) return '';

  if (/bitchute\.com/i.test(value)) {
    try {
      const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
      const parts = url.pathname.split('/').filter(Boolean);
      const index = parts.findIndex((part) => {
        const lower = part.toLowerCase();
        return lower === 'channel' || lower === 'c';
      });
      if (index >= 0 && parts[index + 1]) {
        value = decodeURIComponent(parts[index + 1]);
      } else if (parts.length) {
        value = decodeURIComponent(parts[parts.length - 1]);
      }
    } catch (_) {}
  }

  value = value.replace(/^\/+|\/+$/g, '');
  value = value.replace(/^channel\//i, '');
  value = value.replace(/^@/, '');
  return value.trim();
}

function stripMarkup(value) {
  return String(value == null ? '' : value)
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function fetchChannelAndVideos(rawInput) {
  const query = normalizeChannelQuery(rawInput);
  if (!query) {
    throw new Error('Enter a channel name, slug, ID, or channel URL.');
  }

  let channel = await apiChannel(query);
  if (!channel) {
    const results = await searchChannels(query);
    if (results.length) {
      const needle = query.toLowerCase();
      const exact = results.find(
        (result) => stripMarkup(result.message).toLowerCase() === needle
      );
      const chosen = exact || results[0];
      if (chosen && chosen.id) {
        channel = await apiChannel(chosen.id);
      }
    }
  }

  if (!channel) {
    throw new Error(
      `No channel found for "${query}". Try the channel URL, slug, or ID.`
    );
  }

  const videos = await fetchAllChannelVideos(channel);
  return { ok: true, channel: publicChannel(channel), videos };
}

async function fetchAllChannelVideos(channel) {
  const videos = [];
  const seen = new Set();
  const total = Number(channel.video_count);
  let offset = 0;

  while (videos.length < MAX_VIDEOS) {
    const data = await bitchutePost('/channel/videos', {
      channel_id: channel.channel_id,
      offset,
      limit: PAGE_LIMIT
    });
    const page = data && Array.isArray(data.videos) ? data.videos : [];
    if (!page.length) break;

    for (const video of page) {
      if (!video || !video.video_id || seen.has(video.video_id)) continue;
      seen.add(video.video_id);
      videos.push(publicVideo(video));
    }

    offset += page.length;
    if (Number.isFinite(total) && total > 0 && videos.length >= total) break;
    if (page.length < PAGE_LIMIT) break;
    await sleep(80);
  }

  return videos;
}

function publicChannel(channel) {
  const id = String(channel.channel_id || '');
  return {
    channel_id: id,
    channel_name: channel.channel_name || channel.url_slug || id,
    description: channel.description || '',
    url_slug: channel.url_slug || '',
    thumbnail_url: channel.thumbnail_url || '',
    video_count: Number(channel.video_count) || 0,
    subscriber_count: Number(channel.subscriber_count) || 0,
    channel_url: `https://www.bitchute.com/channel/${encodeURIComponent(id)}/`
  };
}

function publicVideo(video) {
  const id = String(video.video_id);
  return {
    video_id: id,
    video_name: video.video_name || id,
    description: video.description || '',
    date_published: video.date_published || '',
    duration: video.duration || '',
    thumbnail_url: video.thumbnail_url || '',
    view_count: Number(video.view_count) || 0,
    video_url: videoUrl(id)
  };
}

function videoUrl(videoId) {
  return `https://www.bitchute.com/video/${encodeURIComponent(videoId)}/`;
}

// ---------------------------------------------------------------------------
// Queue storage
// ---------------------------------------------------------------------------

function emptyQueue() {
  return {
    status: 'idle',
    channel: null,
    items: [],
    settings: { delayMs: DEFAULT_DELAY_MS },
    tabId: null,
    currentVideoId: null,
    error: null,
    createdAt: null,
    finishedAt: null,
    updatedAt: null
  };
}

function normalizeQueueItem(item) {
  const videoId = item && item.video_id ? String(item.video_id) : '';
  return {
    video_id: videoId,
    video_name: String((item && item.video_name) || videoId),
    duration: (item && item.duration) || '',
    thumbnail_url: (item && item.thumbnail_url) || '',
    date_published: (item && item.date_published) || '',
    video_url: (item && item.video_url) || (videoId ? videoUrl(videoId) : ''),
    status: (item && item.status) || 'pending',
    error: (item && item.error) || null,
    downloadId: item && Number.isInteger(item.downloadId) ? item.downloadId : null,
    filename: (item && item.filename) || null,
    mediaUrl: (item && item.mediaUrl) || null,
    startedAt: (item && item.startedAt) || null,
    queuedAt: (item && item.queuedAt) || null,
    finishedAt: (item && item.finishedAt) || null
  };
}

function normalizeQueue(raw) {
  if (!raw || typeof raw !== 'object') return emptyQueue();
  const queue = emptyQueue();
  queue.status = typeof raw.status === 'string' ? raw.status : 'idle';
  queue.channel = raw.channel && typeof raw.channel === 'object' ? raw.channel : null;
  queue.items = Array.isArray(raw.items) ? raw.items.map(normalizeQueueItem) : [];
  queue.settings = { delayMs: clampDelay(raw.settings && raw.settings.delayMs) };
  queue.tabId = Number.isInteger(raw.tabId) ? raw.tabId : null;
  queue.currentVideoId = typeof raw.currentVideoId === 'string' ? raw.currentVideoId : null;
  queue.error = typeof raw.error === 'string' ? raw.error : null;
  queue.createdAt = raw.createdAt || null;
  queue.finishedAt = raw.finishedAt || null;
  queue.updatedAt = raw.updatedAt || null;
  return queue;
}

async function loadQueue() {
  if (queueState) return queueState;
  const data = await chrome.storage.local.get(QUEUE_KEY);
  queueState = normalizeQueue(data[QUEUE_KEY]);
  return queueState;
}

async function saveQueue() {
  if (!queueState) return;
  queueState.updatedAt = Date.now();
  await chrome.storage.local.set({ [QUEUE_KEY]: queueState });
}

function clampDelay(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_DELAY_MS;
  return Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, Math.round(number)));
}

// ---------------------------------------------------------------------------
// Queue control messages
// ---------------------------------------------------------------------------

async function startDownloads(message) {
  const queue = await loadQueue();
  if (queue.status === 'running' || queue.status === 'paused') {
    return {
      ok: false,
      error: 'A queue is already active. Cancel it or wait for it to finish.'
    };
  }

  const channel = message && message.channel;
  const selected = message && Array.isArray(message.videos) ? message.videos : [];
  if (!channel || (!channel.channel_id && !channel.channel_name)) {
    throw new Error('Missing channel information.');
  }
  if (!selected.length) {
    throw new Error('Select at least one video to download.');
  }

  const items = selected
    .filter((video) => video && video.video_id)
    .map((video) => normalizeQueueItem({
      video_id: String(video.video_id),
      video_name: video.video_name || video.video_id,
      duration: video.duration,
      thumbnail_url: video.thumbnail_url,
      date_published: video.date_published,
      video_url: video.video_url || videoUrl(video.video_id),
      status: 'pending'
    }));
  if (!items.length) {
    throw new Error('Select at least one video to download.');
  }

  queue.status = 'running';
  queue.channel = {
    channel_id: channel.channel_id || '',
    channel_name: channel.channel_name || 'BitChute channel',
    thumbnail_url: channel.thumbnail_url || ''
  };
  queue.items = items;
  queue.settings = { delayMs: clampDelay(message.settings && message.settings.delayMs) };
  queue.tabId = null;
  queue.currentVideoId = null;
  queue.error = null;
  queue.createdAt = Date.now();
  queue.finishedAt = null;
  queueState = queue;
  await saveQueue();
  await ensurePumpAlarm();
  pump().catch(() => {});

  return { ok: true, queue };
}

async function pauseDownloads() {
  const queue = await loadQueue();
  if (queue.status !== 'running' && queue.status !== 'paused') {
    return { ok: false, error: 'There is no active queue to pause.' };
  }
  queue.status = 'paused';
  await saveQueue();
  await clearPumpAlarm();
  return { ok: true, queue };
}

async function resumeDownloads() {
  const queue = await loadQueue();
  if (queue.status === 'running') {
    return { ok: true, queue };
  }
  if (queue.status !== 'paused') {
    return { ok: false, error: 'There is no paused queue to resume.' };
  }
  queue.status = 'running';
  queue.error = null;
  await saveQueue();
  await ensurePumpAlarm();
  pump().catch(() => {});
  return { ok: true, queue };
}

async function cancelDownloads() {
  const queue = await loadQueue();
  if (queue.status !== 'running' && queue.status !== 'paused') {
    return { ok: true, queue };
  }
  queue.status = 'cancelled';
  queue.finishedAt = Date.now();
  for (const item of queue.items) {
    if (item.status === 'pending' || item.status === 'processing') {
      item.status = 'cancelled';
      item.startedAt = null;
    }
  }
  if (queue.tabId != null) {
    await closeTab(queue.tabId);
  }
  queue.tabId = null;
  queue.currentVideoId = null;
  await saveQueue();
  await clearPumpAlarm();
  return { ok: true, queue };
}

async function retryFailed() {
  const queue = await loadQueue();
  if (queue.status === 'running' || queue.status === 'paused') {
    return { ok: false, error: 'Stop the active queue before retrying failed videos.' };
  }
  let count = 0;
  for (const item of queue.items) {
    if (item.status !== 'failed') continue;
    item.status = 'pending';
    item.error = null;
    item.downloadId = null;
    item.filename = null;
    item.mediaUrl = null;
    item.startedAt = null;
    item.queuedAt = null;
    item.finishedAt = null;
    count += 1;
  }
  if (!count) {
    return { ok: false, error: 'There are no failed videos to retry.' };
  }
  queue.status = 'running';
  queue.error = null;
  queue.finishedAt = null;
  queue.tabId = null;
  queue.currentVideoId = null;
  await saveQueue();
  await ensurePumpAlarm();
  pump().catch(() => {});
  return { ok: true, queue };
}

async function clearQueue() {
  const queue = await loadQueue();
  if (queue.status === 'running' || queue.status === 'paused') {
    return { ok: false, error: 'Stop the active queue before clearing it.' };
  }
  if (queue.tabId != null) {
    await closeTab(queue.tabId);
  }
  if (nextTimer) {
    clearTimeout(nextTimer);
    nextTimer = null;
  }
  queueState = emptyQueue();
  await saveQueue();
  await clearPumpAlarm();
  return { ok: true, queue: queueState };
}

// ---------------------------------------------------------------------------
// Queue worker
// ---------------------------------------------------------------------------

async function pump() {
  if (pumping) return;

  const queue = await loadQueue();
  if (queue.status !== 'running') {
    if (queue.status !== 'paused') await clearPumpAlarm();
    return;
  }

  pumping = true;
  try {
    // Recover anything left behind by a service worker restart.
    if (queue.tabId != null) {
      await closeTab(queue.tabId);
      queue.tabId = null;
    }
    for (const item of queue.items) {
      if (item.status === 'processing') {
        item.status = 'pending';
        item.startedAt = null;
        item.error = null;
      }
    }
    queue.currentVideoId = null;

    if (queue.status !== 'running') {
      await saveQueue();
      return;
    }

    const item = queue.items.find((entry) => entry.status === 'pending');
    if (!item) {
      queue.status = 'completed';
      queue.finishedAt = Date.now();
      queue.currentVideoId = null;
      queue.tabId = null;
      await saveQueue();
      await clearPumpAlarm();
      return;
    }

    await processItem(queue, item);
  } catch (err) {
    queue.error = cleanError(err);
    queue.status = 'paused';
    queue.currentVideoId = null;
    if (queue.tabId != null) {
      await closeTab(queue.tabId);
      queue.tabId = null;
    }
    await saveQueue();
    await clearPumpAlarm();
  } finally {
    pumping = false;
  }

  const after = await loadQueue();
  if (after.status === 'running') {
    await ensurePumpAlarm();
    scheduleNext(after);
  } else {
    await clearPumpAlarm();
  }
}

function scheduleNext(queue) {
  const delay = clampDelay(queue.settings && queue.settings.delayMs);
  if (nextTimer) clearTimeout(nextTimer);
  nextTimer = setTimeout(() => {
    nextTimer = null;
    pump().catch(() => {});
  }, delay);
}

async function processItem(queue, item) {
  item.status = 'processing';
  item.startedAt = Date.now();
  item.error = null;
  queue.currentVideoId = item.video_id;
  queue.error = null;
  await saveQueue();

  let tabId = null;
  try {
    tabId = await openVideoTab(item.video_url || videoUrl(item.video_id));
    queue.tabId = tabId;
    await saveQueue();

    if (!isRunning(queue)) {
      await pauseOrCancelItem(queue, item, tabId);
      return;
    }

    await waitForTabComplete(tabId, TAB_LOAD_TIMEOUT_MS);
    if (!isRunning(queue)) {
      await pauseOrCancelItem(queue, item, tabId);
      return;
    }

    const result = await requestMediaUrl(tabId, MEDIA_TIMEOUT_MS);
    if (!result || !result.ok || !result.mediaUrl) {
      throw new Error((result && result.error) || 'The player did not expose a download link.');
    }
    if (!isRunning(queue)) {
      await pauseOrCancelItem(queue, item, tabId);
      return;
    }

    const channelName = queue.channel && queue.channel.channel_name;
    const filename = buildFilename(channelName, item, result.mediaUrl);
    const download = await startChromeDownload(result.mediaUrl, filename, channelName, item);

    item.downloadId = download.downloadId;
    item.filename = download.filename;
    item.mediaUrl = result.mediaUrl;
    item.status = 'downloading';
    item.queuedAt = Date.now();
    queue.currentVideoId = null;
    await saveQueue();

    await closeTab(tabId);
    tabId = null;
    queue.tabId = null;
    await saveQueue();
  } catch (err) {
    if (tabId != null) {
      await closeTab(tabId);
    }
    queue.tabId = null;
    queue.currentVideoId = null;
    if (queue.status === 'cancelled') {
      item.status = 'cancelled';
      item.startedAt = null;
      item.error = null;
    } else if (queue.status === 'paused') {
      item.status = 'pending';
      item.startedAt = null;
      item.error = null;
    } else {
      item.status = 'failed';
      item.error = cleanError(err);
      item.finishedAt = Date.now();
    }
    await saveQueue();
  }
}

function isRunning(queue) {
  return queue.status === 'running';
}

async function pauseOrCancelItem(queue, item, tabId) {
  if (tabId != null) {
    await closeTab(tabId);
    queue.tabId = null;
  }
  if (queue.status === 'cancelled') {
    item.status = 'cancelled';
    item.startedAt = null;
    item.error = null;
  } else {
    item.status = 'pending';
    item.startedAt = null;
    item.error = null;
  }
  queue.currentVideoId = null;
  await saveQueue();
}

async function startChromeDownload(mediaUrl, filename, channelName, item) {
  try {
    const downloadId = await chrome.downloads.download({
      url: mediaUrl,
      filename,
      saveAs: false,
      conflictAction: 'uniquify'
    });
    return { downloadId, filename };
  } catch (firstError) {
    const fallbackName = buildFilename(
      channelName,
      { video_name: item.video_id, video_id: item.video_id },
      mediaUrl
    );
    if (fallbackName === filename) throw firstError;
    const downloadId = await chrome.downloads.download({
      url: mediaUrl,
      filename: fallbackName,
      saveAs: false,
      conflictAction: 'uniquify'
    });
    return { downloadId, filename: fallbackName };
  }
}

function sanitizeFilenamePart(value, fallback) {
  let text = String(value == null ? '' : value).normalize('NFKC');
  text = text.replace(/[<>:"/\\|?*\u0000-\u001F\u007F]/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(/^[.\s]+|[.\s]+$/g, '');
  if (text.length > 100) text = text.slice(0, 100).trim();
  return text || fallback;
}

function extensionFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match) return `.${match[1].toLowerCase()}`;
  } catch (_) {}
  return '.mp4';
}

function buildFilename(channelName, item, mediaUrl) {
  const folder = sanitizeFilenamePart(channelName || 'BitChute', 'BitChute');
  const base = sanitizeFilenamePart(
    (item && item.video_name) || (item && item.video_id) || 'video',
    (item && item.video_id) || 'video'
  );
  return `${folder}/${base}${extensionFromUrl(mediaUrl)}`;
}

// ---------------------------------------------------------------------------
// Tabs and player page
// ---------------------------------------------------------------------------

async function openVideoTab(url) {
  const tab = await chrome.tabs.create({ url, active: false });
  if (tab.id == null) throw new Error('Chrome did not create a tab for the video.');
  return tab.id;
}

async function closeTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) return;
    const address = tab.url || tab.pendingUrl || '';
    if (!/^https:\/\/www\.bitchute\.com\/video\//i.test(address)) return;
    await chrome.tabs.remove(tabId);
  } catch (_) {}
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (error) reject(error);
      else resolve();
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        finish();
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId) {
        finish(new Error('The video tab was closed before it finished loading.'));
      }
    };

    timer = setTimeout(() => {
      finish(new Error('Timed out waiting for the video page to load.'));
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.get(tabId)
      .then((tab) => {
        if (tab && tab.status === 'complete') finish();
      })
      .catch(() => finish(new Error('The video tab is no longer available.')));
  });
}

function sendTabMessage(tabId, message, options, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Timed out waiting for the video page to respond.'));
    }, timeoutMs || 20000);

    chrome.tabs.sendMessage(tabId, message, options, (response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(response);
    });
  });
}

async function requestMediaUrl(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;

  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab) {
        return { ok: false, error: 'The video tab is no longer available.' };
      }
    } catch (_) {
      return { ok: false, error: 'The video tab was closed.' };
    }

    try {
      const remaining = Math.max(1000, deadline - Date.now());
      const response = await sendTabMessage(
        tabId,
        { type: 'BC_REQUEST_MEDIA_URL' },
        { frameId: 0 },
        remaining
      );
      if (response && response.ok && response.mediaUrl) return response;
      if (response && response.ok === false) {
        return { ok: false, error: response.error || 'No download link found.' };
      }
      lastError = new Error('The video page did not return a download link.');
    } catch (err) {
      lastError = err;
    }

    await sleep(400);
  }

  return {
    ok: false,
    error: cleanError(lastError) || 'Timed out waiting for the player download button.'
  };
}

// ---------------------------------------------------------------------------
// Download events
// ---------------------------------------------------------------------------

chrome.downloads.onChanged.addListener((delta) => {
  handleDownloadChanged(delta).catch(() => {});
});

async function handleDownloadChanged(delta) {
  if (!delta || !Number.isInteger(delta.id)) return;
  const queue = await loadQueue();
  const item = queue.items.find((entry) => entry.downloadId === delta.id);
  if (!item) return;

  let changed = false;
  if (delta.state && delta.state.current === 'complete') {
    if (item.status !== 'done') {
      item.status = 'done';
      item.error = null;
      item.finishedAt = Date.now();
      changed = true;
    }
  } else if (delta.state && delta.state.current === 'interrupted') {
    item.status = 'failed';
    item.error = delta.error && delta.error.current
      ? `Download stopped: ${delta.error.current}`
      : 'The download was interrupted.';
    item.finishedAt = Date.now();
    changed = true;
  }

  if (changed) await saveQueue();
}

// ---------------------------------------------------------------------------
// Alarms and startup
// ---------------------------------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== PUMP_ALARM) return;
  pump().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  resumeOnStartup().catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  resumeOnStartup().catch(() => {});
});

async function resumeOnStartup() {
  const queue = await loadQueue();
  if (queue.status === 'running') {
    await ensurePumpAlarm();
    pump().catch(() => {});
  }
}

async function ensurePumpAlarm() {
  const existing = await chrome.alarms.get(PUMP_ALARM);
  if (!existing) {
    await chrome.alarms.create(PUMP_ALARM, { periodInMinutes: 1 });
  }
}

async function clearPumpAlarm() {
  try {
    await chrome.alarms.clear(PUMP_ALARM);
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanError(err) {
  if (!err) return '';
  const message = typeof err === 'string' ? err : (err.message || String(err));
  return String(message).replace(/^Error:\s*/i, '').trim();
}
