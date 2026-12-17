(() => {
  'use strict';

  const QUEUE_KEY = 'downloadQueue';
  const MAX_RENDERED_VIDEOS = 400;
  const MAX_QUEUE_ROWS = 500;
  const STATUS_LABELS = {
    pending: 'Waiting',
    processing: 'Opening player',
    downloading: 'Downloading',
    done: 'Done',
    failed: 'Failed',
    cancelled: 'Cancelled'
  };

  const state = {
    channel: null,
    videos: [],
    selected: new Set(),
    filter: '',
    queue: null,
    startBusy: false,
    queueRenderKey: '',
    queueRows: []
  };

  const els = {};
  let toastTimer = null;

  function bindElements() {
    const ids = [
      'channel-form', 'channel-input', 'fetch-btn', 'lookup-error',
      'channel-result', 'channel-avatar', 'channel-name', 'channel-link',
      'channel-meta', 'select-all', 'select-all-label', 'video-filter',
      'selected-count', 'delay-input', 'start-btn', 'video-list-note',
      'video-list', 'panel-mass-download', 'panel-queue', 'tab-btn-mass',
      'tab-btn-queue', 'queue-badge', 'queue-title', 'queue-subtitle',
      'pause-btn', 'resume-btn', 'retry-btn', 'cancel-btn', 'clear-btn',
      'queue-progress-wrap', 'queue-progress-bar', 'queue-progress-text',
      'queue-stats', 'stat-total', 'stat-pending', 'stat-active', 'stat-done',
      'stat-failed', 'stat-cancelled', 'queue-error', 'queue-current',
      'queue-list', 'open-folder-btn', 'toast'
    ];

    for (const id of ids) {
      els[toCamel(id)] = document.getElementById(id);
    }
  }

  function toCamel(id) {
    return id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
  }

  async function init() {
    bindElements();
    bindEvents();
    await loadQueue();
    renderQueue();
    switchTab('mass-download');
  }

  function bindEvents() {
    els.channelForm.addEventListener('submit', (event) => {
      event.preventDefault();
      fetchChannel();
    });

    els.selectAll.addEventListener('change', onSelectAllChanged);
    els.videoFilter.addEventListener('input', () => {
      state.filter = els.videoFilter.value;
      renderVideoList();
      updateSelectionUI();
    });

    els.startBtn.addEventListener('click', startDownloads);

    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    });

    els.pauseBtn.addEventListener('click', () => runQueueAction('PAUSE_DOWNLOADS'));
    els.resumeBtn.addEventListener('click', () => runQueueAction('RESUME_DOWNLOADS'));
    els.cancelBtn.addEventListener('click', () => runQueueAction('CANCEL_DOWNLOADS'));
    els.retryBtn.addEventListener('click', () => runQueueAction('RETRY_FAILED'));
    els.clearBtn.addEventListener('click', () => runQueueAction('CLEAR_QUEUE'));

    els.openFolderBtn.addEventListener('click', () => {
      sendMessage({ type: 'OPEN_DOWNLOAD_FOLDER' });
    });

    els.channelAvatar.addEventListener('error', () => {
      els.channelAvatar.hidden = true;
    });

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[QUEUE_KEY]) return;
      state.queue = changes[QUEUE_KEY].newValue || null;
      renderQueue();
      updateVideoStatuses();
    });
  }

  // -------------------------------------------------------------------------
  // Messaging and storage helpers
  // -------------------------------------------------------------------------

  function sendMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response || { ok: false, error: 'No response from the extension background.' });
        });
      } catch (err) {
        resolve({ ok: false, error: (err && err.message) || String(err) });
      }
    });
  }

  function storageGet(key) {
    return new Promise((resolve) => {
      chrome.storage.local.get(key, (data) => resolve(data || {}));
    });
  }

  async function loadQueue() {
    const data = await storageGet(QUEUE_KEY);
    state.queue = data[QUEUE_KEY] || null;
  }

  // -------------------------------------------------------------------------
  // Channel lookup and video list
  // -------------------------------------------------------------------------

  async function fetchChannel() {
    const input = els.channelInput.value.trim();
    hideError(els.lookupError);

    if (!input) {
      showError(els.lookupError, 'Enter a channel name, slug, ID, or channel URL.');
      els.channelInput.focus();
      return;
    }

    setLookupBusy(true);
    try {
      const response = await sendMessage({ type: 'FETCH_CHANNEL', input });
      if (!response.ok) {
        showError(els.lookupError, response.error || 'Could not load the channel.');
        els.channelResult.hidden = true;
        return;
      }

      state.channel = response.channel;
      state.videos = Array.isArray(response.videos) ? response.videos : [];
      state.selected = new Set(state.videos.map((video) => video.video_id));
      state.filter = '';
      els.videoFilter.value = '';

      renderChannelHeader();
      renderVideoList();
      updateSelectionUI();
      updateVideoStatuses();
      els.channelResult.hidden = false;

      if (!state.videos.length) {
        showToast('This channel has no public videos.');
      }
    } catch (err) {
      showError(els.lookupError, (err && err.message) || String(err));
    } finally {
      setLookupBusy(false);
    }
  }

  function setLookupBusy(busy) {
    els.fetchBtn.disabled = busy;
    els.fetchBtn.textContent = busy ? 'Loading…' : 'Find videos';
  }

  function renderChannelHeader() {
    const channel = state.channel;
    if (!channel) return;

    els.channelName.textContent = channel.channel_name || channel.channel_id;
    els.channelLink.href = channel.channel_url;
    els.channelLink.textContent = String(channel.channel_url || '').replace(/^https?:\/\/(www\.)?/i, '');

    if (channel.thumbnail_url) {
      els.channelAvatar.src = channel.thumbnail_url;
      els.channelAvatar.hidden = false;
    } else {
      els.channelAvatar.removeAttribute('src');
      els.channelAvatar.hidden = true;
    }

    const count = state.videos.length || channel.video_count || 0;
    const parts = [`${count} video${count === 1 ? '' : 's'}`];
    if (channel.subscriber_count) {
      parts.push(`${formatNumber(channel.subscriber_count)} subscriber${channel.subscriber_count === 1 ? '' : 's'}`);
    }
    els.channelMeta.textContent = parts.join(' · ');
  }

  function renderVideoList() {
    els.videoList.textContent = '';

    if (!state.videos.length) {
      els.videoListNote.hidden = false;
      els.videoListNote.textContent = 'No public videos were found for this channel.';
      return;
    }

    const query = state.filter.trim().toLowerCase();
    const matched = query
      ? state.videos.filter((video) => String(video.video_name || '').toLowerCase().includes(query))
      : state.videos;

    if (!matched.length) {
      els.videoListNote.hidden = false;
      els.videoListNote.textContent = `No videos match "${state.filter.trim()}".`;
      return;
    }

    const shown = matched.slice(0, MAX_RENDERED_VIDEOS);
    if (matched.length > shown.length) {
      els.videoListNote.hidden = false;
      els.videoListNote.textContent = `Showing ${shown.length} of ${matched.length} matching videos. Use the filter to narrow the list.`;
    } else {
      els.videoListNote.hidden = true;
      els.videoListNote.textContent = '';
    }

    const statusMap = getQueueStatusMap();
    const fragment = document.createDocumentFragment();
    for (const video of shown) {
      fragment.appendChild(buildVideoRow(video, statusMap));
    }
    els.videoList.appendChild(fragment);
    updateSelectionUI();
  }

  function buildVideoRow(video, statusMap) {
    const row = document.createElement('div');
    row.className = 'video-row';
    row.dataset.videoId = video.video_id;

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = state.selected.has(video.video_id);
    checkbox.setAttribute('aria-label', `Select ${video.video_name || video.video_id}`);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selected.add(video.video_id);
      else state.selected.delete(video.video_id);
      row.classList.toggle('is-selected', checkbox.checked);
      updateSelectionUI();
    });
    row.appendChild(checkbox);

    let thumb;
    if (video.thumbnail_url) {
      thumb = document.createElement('img');
      thumb.className = 'video-thumb';
      thumb.loading = 'lazy';
      thumb.referrerPolicy = 'no-referrer';
      thumb.alt = '';
      thumb.src = video.thumbnail_url;
      thumb.addEventListener('error', () => {
        const placeholder = buildPlaceholder();
        if (thumb.parentNode) thumb.replaceWith(placeholder);
      });
    } else {
      thumb = buildPlaceholder();
    }
    row.appendChild(thumb);

    const info = document.createElement('div');
    info.className = 'video-info';

    const link = document.createElement('a');
    link.className = 'video-title';
    link.href = video.video_url || `https://www.bitchute.com/video/${encodeURIComponent(video.video_id)}/`;
    link.target = '_blank';
    link.rel = 'noreferrer';
    link.textContent = video.video_name || video.video_id;
    info.appendChild(link);

    const meta = document.createElement('div');
    meta.className = 'video-meta';
    meta.textContent = buildVideoMeta(video);
    info.appendChild(meta);
    row.appendChild(info);

    const pill = document.createElement('span');
    pill.className = 'pill';
    if (statusMap.has(video.video_id)) {
      applyStatusPill(pill, statusMap.get(video.video_id));
    } else {
      pill.hidden = true;
    }
    row.appendChild(pill);

    row.classList.toggle('is-selected', checkbox.checked);
    row.addEventListener('click', (event) => {
      if (event.target.closest('a, input, button')) return;
      checkbox.click();
    });

    return row;
  }

  function buildPlaceholder() {
    const placeholder = document.createElement('div');
    placeholder.className = 'thumb-placeholder';
    placeholder.setAttribute('aria-hidden', 'true');
    return placeholder;
  }

  function buildVideoMeta(video) {
    const parts = [];
    if (video.duration) parts.push(video.duration);
    const date = formatDate(video.date_published);
    if (date) parts.push(date);
    if (video.view_count) parts.push(`${formatNumber(video.view_count)} views`);
    return parts.join(' · ');
  }

  function onSelectAllChanged() {
    const query = state.filter.trim().toLowerCase();
    const matched = query
      ? state.videos.filter((video) => String(video.video_name || '').toLowerCase().includes(query))
      : state.videos;
    const shouldSelect = els.selectAll.checked;

    for (const video of matched) {
      if (shouldSelect) state.selected.add(video.video_id);
      else state.selected.delete(video.video_id);
    }

    els.videoList.querySelectorAll('.video-row').forEach((row) => {
      const checkbox = row.querySelector('input[type="checkbox"]');
      const checked = state.selected.has(row.dataset.videoId);
      if (checkbox) checkbox.checked = checked;
      row.classList.toggle('is-selected', checked);
    });

    updateSelectionUI();
  }

  function updateSelectionUI() {
    const selectedCount = state.selected.size;
    els.selectedCount.textContent = `${selectedCount} selected`;

    els.startBtn.disabled = state.startBusy || selectedCount === 0;
    if (state.startBusy) {
      els.startBtn.textContent = 'Starting…';
    } else {
      els.startBtn.textContent = selectedCount
        ? `Start download (${selectedCount})`
        : 'Start download';
    }

    const query = state.filter.trim().toLowerCase();
    const matched = query
      ? state.videos.filter((video) => String(video.video_name || '').toLowerCase().includes(query))
      : state.videos;

    let selectedMatched = 0;
    for (const video of matched) {
      if (state.selected.has(video.video_id)) selectedMatched += 1;
    }

    els.selectAll.disabled = matched.length === 0;
    els.selectAll.checked = matched.length > 0 && selectedMatched === matched.length;
    els.selectAll.indeterminate = selectedMatched > 0 && selectedMatched < matched.length;
    els.selectAllLabel.textContent = query
      ? `Select matching (${matched.length})`
      : 'Select all';
  }

  async function startDownloads() {
    if (!state.channel || state.startBusy) return;

    const selectedVideos = state.videos
      .filter((video) => state.selected.has(video.video_id))
      .map((video) => ({
        video_id: video.video_id,
        video_name: video.video_name,
        duration: video.duration,
        thumbnail_url: video.thumbnail_url,
        date_published: video.date_published,
        video_url: video.video_url
      }));
    if (!selectedVideos.length) return;

    state.startBusy = true;
    updateSelectionUI();

    const delayMs = Number(els.delayInput.value) || 1500;
    const response = await sendMessage({
      type: 'START_DOWNLOADS',
      channel: state.channel,
      videos: selectedVideos,
      settings: { delayMs }
    });

    state.startBusy = false;
    updateSelectionUI();

    if (!response.ok) {
      showToast(response.error || 'Could not start the downloads.', true);
      return;
    }
    if (response.queue) {
      state.queue = response.queue;
      renderQueue();
      updateVideoStatuses();
    }
    switchTab('queue');
    showToast(`Started ${selectedVideos.length} video${selectedVideos.length === 1 ? '' : 's'}.`);
  }

  // -------------------------------------------------------------------------
  // Queue
  // -------------------------------------------------------------------------

  function getQueueStatusMap() {
    const map = new Map();
    if (!state.queue || !Array.isArray(state.queue.items)) return map;
    for (const item of state.queue.items) {
      if (item && item.video_id) map.set(item.video_id, item.status || 'pending');
    }
    return map;
  }

  function getQueueCounts(queue) {
    const counts = {
      total: 0,
      pending: 0,
      active: 0,
      downloading: 0,
      done: 0,
      failed: 0,
      cancelled: 0,
      finished: 0
    };
    if (!queue || !Array.isArray(queue.items)) return counts;

    counts.total = queue.items.length;
    for (const item of queue.items) {
      switch (item.status) {
        case 'pending':
          counts.pending += 1;
          break;
        case 'processing':
          counts.active += 1;
          break;
        case 'downloading':
          counts.downloading += 1;
          counts.active += 1;
          break;
        case 'done':
          counts.done += 1;
          counts.finished += 1;
          break;
        case 'failed':
          counts.failed += 1;
          counts.finished += 1;
          break;
        case 'cancelled':
          counts.cancelled += 1;
          counts.finished += 1;
          break;
        default:
          break;
      }
    }
    return counts;
  }

  function applyStatusPill(element, status) {
    element.className = `pill pill-${status}`;
    element.textContent = STATUS_LABELS[status] || status;
  }

  function updateVideoStatuses() {
    if (!els.videoList) return;
    const statusMap = getQueueStatusMap();
    els.videoList.querySelectorAll('.video-row').forEach((row) => {
      const pill = row.querySelector('.pill');
      if (!pill) return;
      const status = statusMap.get(row.dataset.videoId);
      if (status) {
        applyStatusPill(pill, status);
        pill.hidden = false;
      } else {
        pill.hidden = true;
      }
    });
  }

  function updateQueueBadge(queue) {
    const counts = getQueueCounts(queue);
    const pendingWork = counts.pending + counts.active;
    if (pendingWork > 0) {
      els.queueBadge.textContent = pendingWork > 999 ? '999+' : String(pendingWork);
      els.queueBadge.hidden = false;
    } else {
      els.queueBadge.textContent = '0';
      els.queueBadge.hidden = true;
    }
  }

  function renderQueue() {
    const queue = state.queue;
    updateQueueBadge(queue);

    if (!queue || queue.status === 'idle' || !Array.isArray(queue.items) || !queue.items.length) {
      els.queueTitle.textContent = 'No queue yet';
      els.queueSubtitle.textContent = 'Start a mass download to see progress here.';
      els.pauseBtn.hidden = true;
      els.resumeBtn.hidden = true;
      els.retryBtn.hidden = true;
      els.cancelBtn.hidden = true;
      els.clearBtn.hidden = true;
      els.queueProgressWrap.hidden = true;
      els.queueStats.hidden = true;
      els.queueError.hidden = true;
      els.queueCurrent.hidden = true;
      els.queueList.textContent = '';
      state.queueRenderKey = '';
      state.queueRows = [];
      return;
    }

    const counts = getQueueCounts(queue);
    const status = queue.status || 'idle';
    const channelName = (queue.channel && queue.channel.channel_name) || 'channel';

    els.queueTitle.textContent = channelName;

    if (status === 'running') {
      els.queueSubtitle.textContent = `Working through ${channelName}…`;
    } else if (status === 'paused') {
      els.queueSubtitle.textContent = 'Paused. Resume when you are ready.';
    } else if (status === 'completed') {
      els.queueSubtitle.textContent = counts.downloading > 0
        ? `All videos were handed to Chrome. ${counts.downloading} file${counts.downloading === 1 ? '' : 's'} still saving.`
        : 'Every video in this queue has been processed.';
    } else if (status === 'cancelled') {
      els.queueSubtitle.textContent = 'Queue cancelled. Files already sent to Chrome keep downloading.';
    } else {
      els.queueSubtitle.textContent = '';
    }

    els.pauseBtn.hidden = status !== 'running';
    els.resumeBtn.hidden = status !== 'paused';
    els.cancelBtn.hidden = !(status === 'running' || status === 'paused');
    els.retryBtn.hidden = !(counts.failed > 0 && status !== 'running' && status !== 'paused');
    els.clearBtn.hidden = false;
    els.clearBtn.disabled = status === 'running' || status === 'paused';

    els.queueProgressWrap.hidden = false;
    const percent = counts.total ? Math.round((counts.finished / counts.total) * 100) : 0;
    els.queueProgressBar.style.width = `${percent}%`;
    els.queueProgressText.textContent = `${counts.finished} of ${counts.total} finished (${percent}%)`;

    els.queueStats.hidden = false;
    els.statTotal.textContent = String(counts.total);
    els.statPending.textContent = String(counts.pending);
    els.statActive.textContent = String(counts.active);
    els.statDone.textContent = String(counts.done);
    els.statFailed.textContent = String(counts.failed);
    els.statCancelled.textContent = String(counts.cancelled);

    if (queue.error) {
      showError(els.queueError, queue.error);
    } else {
      hideError(els.queueError);
    }

    const currentItem = queue.currentVideoId
      ? queue.items.find((item) => item.video_id === queue.currentVideoId)
      : null;
    if (status === 'running' && currentItem) {
      els.queueCurrent.hidden = false;
      els.queueCurrent.textContent = `Opening the player for: ${currentItem.video_name || currentItem.video_id}`;
    } else {
      els.queueCurrent.hidden = true;
      els.queueCurrent.textContent = '';
    }

    const renderKey = `${queue.createdAt || ''}|${queue.items.length}|${channelName}`;
    if (state.queueRenderKey !== renderKey) {
      rebuildQueueRows(queue);
      state.queueRenderKey = renderKey;
    }
    updateQueueRows(queue);
  }

  function rebuildQueueRows(queue) {
    els.queueList.textContent = '';
    state.queueRows = [];

    const items = queue.items.slice(0, MAX_QUEUE_ROWS);
    const fragment = document.createDocumentFragment();

    items.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'queue-row';

      const pill = document.createElement('span');
      pill.className = 'pill';

      const main = document.createElement('div');

      const link = document.createElement('a');
      link.className = 'queue-row-title';
      link.href = item.video_url || `https://www.bitchute.com/video/${encodeURIComponent(item.video_id)}/`;
      link.target = '_blank';
      link.rel = 'noreferrer';
      link.textContent = item.video_name || item.video_id;

      const meta = document.createElement('div');
      meta.className = 'queue-row-meta';

      main.append(link, meta);
      row.append(pill, main);
      fragment.appendChild(row);

      state.queueRows.push({ row, pill, meta, index });
    });

    els.queueList.appendChild(fragment);

    if (queue.items.length > items.length) {
      const more = document.createElement('div');
      more.className = 'queue-more';
      more.textContent = `Showing the first ${items.length} of ${queue.items.length} items.`;
      els.queueList.appendChild(more);
    }
  }

  function updateQueueRows(queue) {
    for (const ref of state.queueRows) {
      const item = queue.items[ref.index];
      if (!item) continue;

      applyStatusPill(ref.pill, item.status);

      let metaText = '';
      if (item.status === 'failed') {
        metaText = item.error || 'Download failed.';
      } else if (item.status === 'downloading') {
        metaText = item.filename ? `Saving to ${item.filename}` : 'Download started in Chrome.';
      } else if (item.status === 'done') {
        metaText = item.filename ? `Saved as ${item.filename}` : 'Download complete.';
      } else if (item.status === 'processing') {
        metaText = 'Opening the video page and clicking the player download button…';
      } else if (item.status === 'cancelled') {
        metaText = 'Cancelled.';
      } else {
        metaText = buildVideoMeta(item) || 'Waiting.';
      }

      ref.meta.textContent = metaText;
      ref.meta.classList.toggle('is-error', item.status === 'failed');
    }
  }

  async function runQueueAction(type) {
    const response = await sendMessage({ type });
    if (response && response.queue) {
      state.queue = response.queue;
      renderQueue();
      updateVideoStatuses();
    }
    if (response && !response.ok) {
      showToast(response.error || 'That action failed.', true);
    } else if (type === 'CLEAR_QUEUE') {
      showToast('Queue cleared.');
    }
  }

  // -------------------------------------------------------------------------
  // Tabs, errors, formatting
  // -------------------------------------------------------------------------

  function switchTab(tabName) {
    const showQueue = tabName === 'queue';
    els.tabBtnMass.classList.toggle('is-active', !showQueue);
    els.tabBtnQueue.classList.toggle('is-active', showQueue);
    els.panelMassDownload.hidden = showQueue;
    els.panelQueue.hidden = !showQueue;
  }

  function showError(element, message) {
    element.textContent = message;
    element.hidden = false;
  }

  function hideError(element) {
    element.textContent = '';
    element.hidden = true;
  }

  function showToast(message, isError) {
    els.toast.textContent = message;
    els.toast.classList.toggle('is-error', Boolean(isError));
    els.toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 3200);
  }

  function formatNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '0';
    try {
      return new Intl.NumberFormat('en', {
        notation: 'compact',
        maximumFractionDigits: 1
      }).format(number);
    } catch (_) {
      return String(number);
    }
  }

  function parseDate(value) {
    if (!value) return null;
    let date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      date = new Date(String(value).replace(/\.(\d{3})\d+/, '.$1'));
    }
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function formatDate(value) {
    const date = parseDate(value);
    if (!date) return '';
    try {
      return date.toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      });
    } catch (_) {
      return date.toISOString().slice(0, 10);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
