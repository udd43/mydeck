import { audioEngine } from './audioEngine.js';
import { TurntableDeck, parseYouTubeId, fetchYouTubeMeta } from './deck.js';
import {
  isCamelotCompatible,
  computeSemitoneShiftForCamelot
} from './shared/audioAnalysis.mjs';

const SESSION_KEY = 'at_night_deck_session_v1';
function loadSessionPrefs() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || '{}') || {};
  } catch {
    return {};
  }
}
const sessionPrefs = loadSessionPrefs();
function saveSessionPatch(patch) {
  Object.assign(sessionPrefs, patch);
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(sessionPrefs));
  } catch {}
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

const CRATE_STORAGE_KEY = 'at_night_deck_crate_v1';
let crateItems = [];
let isServerlessHost = false;

function loadCrateFromLocalStorage() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CRATE_STORAGE_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((it) => it && !it.ephemeral && it.type === 'youtube');
  } catch {
    return [];
  }
}

function saveCrateToLocalStorage(items) {
  try {
    const persistable = (items || []).filter((it) => it && !it.ephemeral && it.type === 'youtube');
    localStorage.setItem(CRATE_STORAGE_KEY, JSON.stringify(persistable));
  } catch {}
}

function mergeCrateItems(primary, secondary) {
  const seen = new Set();
  const merged = [];
  for (const list of [primary || [], secondary || []]) {
    for (const item of list) {
      if (!item) continue;
      const key = item.type === 'youtube' && item.videoId ? `yt:${item.videoId}` : `id:${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

async function loadCrateFromServer() {
  try {
    const res = await fetch('/api/crate');
    const data = await res.json();
    isServerlessHost = Boolean(data && data.serverless);
    const serverItems = Array.isArray(data && data.items) ? data.items : [];
    if (isServerlessHost) {
      const ephemeralMp3s = crateItems.filter((it) => it && it.ephemeral);
      crateItems = mergeCrateItems(ephemeralMp3s, mergeCrateItems(loadCrateFromLocalStorage(), serverItems));
      saveCrateToLocalStorage(crateItems);
    } else {
      crateItems = serverItems;
      saveCrateToLocalStorage(crateItems);
    }
    renderCrate();
    if (typeof renderDeckPlaylist === 'function') {
      renderDeckPlaylist('A');
      renderDeckPlaylist('B');
    }
  } catch {
    isServerlessHost = true;
    crateItems = mergeCrateItems(crateItems.filter((it) => it && it.ephemeral), loadCrateFromLocalStorage());
    renderCrate();
  }
}

function addLocalSessionMp3ToCrate(file, fallbackTitle) {
  const title = (fallbackTitle || (file && file.name ? file.name.replace(/\.[^.]+$/, '') : 'Local MP3')).slice(0, 200);
  const created = {
    id: `local_mp3_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: 'mp3',
    title,
    artist: 'Local File (Session)',
    url: URL.createObjectURL(file),
    ephemeral: true,
    addedAt: Date.now()
  };
  crateItems.unshift(created);
  renderCrate();
  return created;
}

function upsertLocalYouTubeToCrate(payload) {
  if (payload.videoId) {
    const existing = crateItems.find((i) => i.type === 'youtube' && i.videoId === payload.videoId);
    if (existing) return existing;
  }
  const newItem = {
    id: payload.id || `youtube_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: 'youtube',
    title: String(payload.title || 'YouTube Track').slice(0, 200),
    artist: String(payload.artist || 'YouTube Vinyl').slice(0, 120),
    videoId: payload.videoId || null,
    url: payload.url || (payload.videoId ? `https://www.youtube.com/watch?v=${payload.videoId}` : null),
    thumbnail: payload.thumbnail || null,
    bpm: payload.bpm || null,
    addedAt: Date.now()
  };
  crateItems.unshift(newItem);
  saveCrateToLocalStorage(crateItems);
  renderCrate();
  return newItem;
}

async function handleCrateAdd(payload) {
  try {
    if (payload.type === 'mp3-upload' && payload.file) {
      if (isServerlessHost) {
        return addLocalSessionMp3ToCrate(payload.file, payload.title);
      }
      const res = await fetch('/api/upload', {
        method: 'POST',
        headers: { 'X-File-Name': encodeURIComponent(payload.file.name) },
        body: payload.file
      });
      if (res.ok) {
        const data = await res.json();
        crateItems = data.items || crateItems;
        saveCrateToLocalStorage(crateItems);
        renderCrate();
        return data.item || null;
      }
      return addLocalSessionMp3ToCrate(payload.file, payload.title);
    }

    if (payload.type === 'youtube') {
      if (isServerlessHost) {
        return upsertLocalYouTubeToCrate(payload);
      }
      const res = await fetch('/api/crate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        const data = await res.json();
        crateItems = data.items || crateItems;
        saveCrateToLocalStorage(crateItems);
        renderCrate();
        return data.item || null;
      }
      return upsertLocalYouTubeToCrate(payload);
    }
  } catch (err) {
    console.warn('Crate save failed, using local fallback:', err);
    if (payload.type === 'mp3-upload' && payload.file) {
      return addLocalSessionMp3ToCrate(payload.file, payload.title);
    }
    if (payload.type === 'youtube') {
      return upsertLocalYouTubeToCrate(payload);
    }
  }
  return null;
}

async function deleteCrateItem(id) {
  const target = crateItems.find((i) => i.id === id);
  if (target && target.ephemeral && target.url && target.url.startsWith('blob:')) {
    try { URL.revokeObjectURL(target.url); } catch {}
  }
  crateItems = crateItems.filter((i) => i.id !== id);
  saveCrateToLocalStorage(crateItems);
  renderCrate();
  if (isServerlessHost || (target && target.ephemeral)) return;
  try {
    const res = await fetch(`/api/crate/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (res.ok) {
      const data = await res.json();
      crateItems = data.items || crateItems;
      saveCrateToLocalStorage(crateItems);
      renderCrate();
    }
  } catch {}
}

// ==================== ROUTING & "NOW SPINNING" STAND ====================
const presetButtons = Array.from(document.querySelectorAll('#ear-preset-group .seg-btn'));
const mixerRoutingBadge = document.getElementById('mixer-routing-badge');
const headerRoutingSummary = document.getElementById('header-routing-summary');
const deviceRoutingBar = document.getElementById('device-routing-bar');
const btnOpenDevices = document.getElementById('btn-open-devices');
const btnScanDevices = document.getElementById('btn-scan-devices');
const selectSpeakerDev = document.getElementById('select-speaker-dev');
const selectEarphoneDev = document.getElementById('select-earphone-dev');
const devModeBtns = Array.from(document.querySelectorAll('.dev-mode-btn'));
const standJacketEl = document.getElementById('stand-jacket');
const standTitleEl = document.getElementById('stand-title');
const crossfaderEl = document.getElementById('crossfader');

function syncEarRoutingSummary() {
  const devMode = audioEngine.multiDeviceMode;
  let summaryText = '';

  if (devMode !== 'off') {
    if (devMode === 'A-spk-B-ear') summaryText = 'A→SPK · B→EAR';
    else if (devMode === 'A-ear-B-spk') summaryText = 'A→EAR · B→SPK';
    else if (devMode === 'precue') summaryText = 'SPK + MON CUE';
    presetButtons.forEach((btn) => btn.classList.remove('active'));
  } else {
    const panA = audioEngine.getDeckPanMode('A');
    const panB = audioEngine.getDeckPanMode('B');
    const nameMap = { L: 'LEFT', R: 'RIGHT', LR: 'STEREO' };
    summaryText = `A→${nameMap[panA]} · B→${nameMap[panB]}`;

    let activePreset = '';
    if (panA === 'L' && panB === 'R') activePreset = 'split';
    else if (panA === 'R' && panB === 'R') activePreset = 'right-only';
    else if (panA === 'LR' && panB === 'LR') activePreset = 'stereo';

    presetButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.preset === activePreset);
    });
  }

  mixerRoutingBadge.textContent = summaryText;
  if (headerRoutingSummary) headerRoutingSummary.textContent = summaryText;
}

let deckA;
let deckB;

function updateNowSpinningStand() {
  if (!deckA || !deckB) return;
  const x = parseFloat(crossfaderEl.value || '0');
  let primary = null;
  if (deckA.isPlaying && !deckB.isPlaying) primary = deckA;
  else if (deckB.isPlaying && !deckA.isPlaying) primary = deckB;
  else if (x <= 0 && deckA.mode !== 'empty') primary = deckA;
  else if (deckB.mode !== 'empty') primary = deckB;
  else if (deckA.mode !== 'empty') primary = deckA;

  if (primary && primary.trackTitle) {
    standTitleEl.textContent = `DECK ${primary.id} · ${primary.trackTitle}`;
    standJacketEl.style.backgroundImage = primary.currentThumb ? `url("${primary.currentThumb}")` : '';
  }
}

let bpmLinkLocked = false;
let tempoGlide = null;

function handleDeckBpmAnalyzed(deck) {
  updateBpmMatchStatusUI();
  if (!bpmLinkLocked || !deck.baseBpm) return;
  const other = deck.id === 'A' ? deckB : deckA;
  const targetBpm = other && other.getEffectiveBpm();
  if (targetBpm) {
    deck.matchToTargetBpm(targetBpm, { phaseRefDeck: other });
    updateBpmMatchStatusUI();
    showToast(`BPM 고정 자동 동기화 → Deck ${deck.id}을 ${targetBpm.toFixed(1)} BPM으로 맞춤`);
  }
}

function handleDeckSpeedChanged(changedDeck) {
  if (tempoGlide && tempoGlide.deck === changedDeck) tempoGlide = null;
  if (bpmLinkLocked && changedDeck.baseBpm) {
    const other = changedDeck.id === 'A' ? deckB : deckA;
    const targetBpm = changedDeck.getEffectiveBpm();
    if (other && other.baseBpm && targetBpm) {
      other.matchToTargetBpm(targetBpm, { allowHalfDouble: true });
    }
  }
  updateBpmMatchStatusUI();
}

async function handleDeckCuesChanged(deck, payload) {
  const match = crateItems.find(
    (i) =>
      (payload.id && i.id === payload.id) ||
      (payload.videoId && i.videoId === payload.videoId) ||
      (payload.url && i.url === payload.url)
  );
  if (!match) return;
  match.hotCues = payload.hotCues;
  match.mainCue = payload.mainCue;
  saveCrateToLocalStorage(crateItems);
  if (isServerlessHost || match.ephemeral) return;
  try {
    await fetch(`/api/crate/${encodeURIComponent(match.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch {}
}

deckA = new TurntableDeck('A', {
  onToast: showToast,
  onCrateAdd: handleCrateAdd,
  onEarChange: syncEarRoutingSummary,
  onTrackChange: (d) => {
    updateNowSpinningStand();
    updateBpmMatchStatusUI();
    logRecordedTrack(d);
    if (typeof renderDeckPlaylist === 'function') renderDeckPlaylist('A');
    if (crateSection && crateSection.classList.contains('open')) renderCrate();
  },
  onBpmChange: handleDeckBpmAnalyzed,
  onSpeedChange: handleDeckSpeedChanged,
  onCuesChange: handleDeckCuesChanged,
  onTrackEnded: (d) => handleDeckTrackEnded(d),
  onPlaylistUrlSubmit: (d, url) => importPlaylistUrlToDeck(d.id, url, { autoLoadFirst: true }),
  onAddToDeckPlaylist: (deckId, track) => addTrackToDeckPlaylist(deckId, track),
  getOtherDeck: () => deckB
});
deckB = new TurntableDeck('B', {
  onToast: showToast,
  onCrateAdd: handleCrateAdd,
  onEarChange: syncEarRoutingSummary,
  onTrackChange: (d) => {
    updateNowSpinningStand();
    updateBpmMatchStatusUI();
    logRecordedTrack(d);
    if (typeof renderDeckPlaylist === 'function') renderDeckPlaylist('B');
    if (crateSection && crateSection.classList.contains('open')) renderCrate();
  },
  onBpmChange: handleDeckBpmAnalyzed,
  onSpeedChange: handleDeckSpeedChanged,
  onCuesChange: handleDeckCuesChanged,
  onTrackEnded: (d) => handleDeckTrackEnded(d),
  onPlaylistUrlSubmit: (d, url) => importPlaylistUrlToDeck(d.id, url, { autoLoadFirst: true }),
  onAddToDeckPlaylist: (deckId, track) => addTrackToDeckPlaylist(deckId, track),
  getOtherDeck: () => deckA
});

presetButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    audioEngine.ensureContext();
    if (audioEngine.multiDeviceMode !== 'off') {
      setMultiDeviceModeUI('off', { silent: true });
    }
    const preset = btn.dataset.preset;
    if (preset === 'split') {
      deckA.setEarPan('L', { silent: true });
      deckB.setEarPan('R', { silent: true });
      showToast('이어폰 좌·우 분리: 왼쪽 팬(A) → 왼쪽 이어폰, 오른쪽 팬(B) → 오른쪽 이어폰');
    } else if (preset === 'right-only') {
      deckA.setEarPan('R', { silent: true });
      deckB.setEarPan('R', { silent: true });
      showToast('우측 이어폰 전용: 양쪽 팬(A·B) 모두 오른쪽 이어폰에서 재생됩니다');
    } else if (preset === 'stereo') {
      deckA.setEarPan('LR', { silent: true });
      deckB.setEarPan('LR', { silent: true });
      showToast('양쪽 스테레오 출력 모드로 전환되었습니다');
    }
    syncEarRoutingSummary();
  });
});

// ==================== DUAL AUDIO OUTPUT DEVICE ROUTING ====================
let scannedOnce = false;

async function populateOutputDevices({ notify = false } = {}) {
  if (!audioEngine.supportsMultiDeviceOutput()) {
    showToast('스피커·이어폰 멀티 장치 분리 출력은 Chrome 브라우저에서 지원됩니다.');
    return;
  }
  audioEngine.ensureContext();
  const outputs = await audioEngine.unlockAndListOutputDevices();
  scannedOnce = true;

  if (!outputs.length) {
    if (notify) showToast('감지된 오디오 출력 장치가 없습니다.');
    return;
  }

  const prevSpk = selectSpeakerDev.value;
  const prevEar = selectEarphoneDev.value;

  selectSpeakerDev.innerHTML = '';
  selectEarphoneDev.innerHTML = '';

  outputs.forEach((dev, idx) => {
    const label = dev.label || `오디오 출력 장치 ${idx + 1}`;
    const optS = document.createElement('option');
    optS.value = dev.deviceId;
    optS.textContent = label;
    selectSpeakerDev.appendChild(optS);

    const optE = document.createElement('option');
    optE.value = dev.deviceId;
    optE.textContent = label;
    selectEarphoneDev.appendChild(optE);
  });

  const spkCandidate =
    outputs.find((d) => /스피커|speaker|built-in/i.test(d.label) && d.deviceId !== 'default') ||
    outputs[0];
  const earCandidate =
    outputs.find((d) => /headphone|헤드폰|airpods|이어폰|ear|buds|beats|sony|bose|usb/i.test(d.label)) ||
    outputs.find((d) => d.deviceId !== spkCandidate.deviceId && d.deviceId !== 'default') ||
    outputs[outputs.length - 1];

  selectSpeakerDev.value = outputs.some((d) => d.deviceId === prevSpk) ? prevSpk : spkCandidate.deviceId;
  selectEarphoneDev.value =
    outputs.some((d) => d.deviceId === prevEar) && prevEar !== 'default'
      ? prevEar
      : earCandidate.deviceId;

  await audioEngine.setSpeakerDevice(selectSpeakerDev.value);
  await audioEngine.setEarphoneDevice(selectEarphoneDev.value);

  if (notify) {
    showToast('오디오 장치 목록이 갱신되었습니다.');
  }
}

function setMultiDeviceModeUI(mode, { silent = false } = {}) {
  audioEngine.setMultiDeviceMode(mode);
  devModeBtns.forEach((b) => b.classList.toggle('active', b.dataset.devmode === mode));
  deckA._applyOutputGains();
  deckB._applyOutputGains();
  deckA.refreshOutputBadge();
  deckB.refreshOutputBadge();
  syncEarRoutingSummary();

  if (!silent) {
    if (mode === 'A-spk-B-ear') showToast('멀티 출력 활성화: Deck A → 스피커 / Deck B → 이어폰');
    else if (mode === 'A-ear-B-spk') showToast('멀티 출력 활성화: Deck A → 이어폰 / Deck B → 스피커');
    else if (mode === 'precue') showToast('DJ 프리큐 모드: 스피커 메인 출력 + MON 데크 이어폰 미리듣기');
    else showToast('단일 출력 장치 모드로 복귀했습니다.');
  }
}

function toggleDeviceBar(forceOpen) {
  const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : deviceRoutingBar.hidden;
  deviceRoutingBar.hidden = !shouldOpen;
  btnOpenDevices.classList.toggle('active', shouldOpen);
  btnOpenDevices.setAttribute('aria-expanded', String(shouldOpen));
  if (shouldOpen && !scannedOnce) {
    populateOutputDevices({ notify: false });
  }
}

btnOpenDevices.addEventListener('click', () => toggleDeviceBar());
document.getElementById('close-devices').addEventListener('click', () => toggleDeviceBar(false));
btnScanDevices.addEventListener('click', () => populateOutputDevices({ notify: true }));

selectSpeakerDev.addEventListener('change', async () => {
  try {
    await audioEngine.setSpeakerDevice(selectSpeakerDev.value);
    showToast(`스피커 장치: ${selectSpeakerDev.selectedOptions[0]?.textContent || ''}`);
  } catch (err) {
    showToast(`스피커 장치 전환 실패: ${err.message}`);
  }
});

selectEarphoneDev.addEventListener('change', async () => {
  try {
    await audioEngine.setEarphoneDevice(selectEarphoneDev.value);
    showToast(`이어폰 장치: ${selectEarphoneDev.selectedOptions[0]?.textContent || ''}`);
  } catch (err) {
    showToast(`이어폰 장치 전환 실패: ${err.message}`);
  }
});

devModeBtns.forEach((btn) => {
  btn.addEventListener('click', async () => {
    const mode = btn.dataset.devmode;
    if (mode !== 'off' && !scannedOnce) {
      await populateOutputDevices({ notify: false });
    }
    setMultiDeviceModeUI(mode);
  });
});

if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    if (scannedOnce) populateOutputDevices({ notify: false });
  });
}

// ==================== LIVE DJ MIXSET MP3 RECORDER + TRACKLIST EXPORT ====================
const btnMixRec = document.getElementById('btn-mix-rec');
const recLabelEl = document.getElementById('rec-label');
let recordedTrackLog = [];

function formatRecStamp(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function logRecordedTrack(deck) {
  if (!audioEngine.isRecording || !deck || !deck.isPlaying || !deck.trackTitle) return;
  const last = recordedTrackLog[recordedTrackLog.length - 1];
  if (last && last.title === deck.trackTitle) return;
  recordedTrackLog.push({
    time: formatRecStamp(audioEngine.getRecordingElapsedSeconds()),
    deck: deck.id,
    title: deck.trackTitle,
    bpm: deck.getEffectiveBpm() ? `${deck.getEffectiveBpm().toFixed(1)} BPM` : ''
  });
}

btnMixRec.addEventListener('click', async () => {
  if (!audioEngine.isRecording) {
    const ok = audioEngine.startMixRecording();
    if (ok) {
      recordedTrackLog = [];
      if (deckA.isPlaying) logRecordedTrack(deckA);
      if (deckB.isPlaying) logRecordedTrack(deckB);
      btnMixRec.classList.add('recording');
      recLabelEl.textContent = 'REC 00:00';
      showToast('디제잉 믹스셋 실시간 녹음을 시작했습니다! 다시 누르면 MP3 + 트랙리스트가 저장됩니다.');
    }
  } else {
    recLabelEl.textContent = 'MP3 변환 중...';
    btnMixRec.disabled = true;
    try {
      const result = await audioEngine.stopMixRecording();
      btnMixRec.classList.remove('recording');
      recLabelEl.textContent = 'REC 믹스 녹음';
      if (result && result.blob) {
        const now = new Date();
        const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
          now.getDate()
        ).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(
          now.getMinutes()
        ).padStart(2, '0')}`;
        const a = document.createElement('a');
        a.href = URL.createObjectURL(result.blob);
        a.download = `AT_Night_Mix_${stamp}.${result.ext}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);

        if (recordedTrackLog.length > 0) {
          const lines = [
            `AT · NIGHT DECK Mixset Tracklist (${stamp})`,
            '==========================================',
            ...recordedTrackLog.map((e, i) => `${e.time}  ${String(i + 1).padStart(2, '0')}. [Deck ${e.deck}] ${e.title}${e.bpm ? ` (${e.bpm})` : ''}`)
          ].join('\n');
          const txtBlob = new Blob([lines], { type: 'text/plain;charset=utf-8' });
          const tLink = document.createElement('a');
          tLink.href = URL.createObjectURL(txtBlob);
          tLink.download = `AT_Night_Mix_${stamp}_tracklist.txt`;
          document.body.appendChild(tLink);
          tLink.click();
          tLink.remove();
          setTimeout(() => URL.revokeObjectURL(tLink.href), 5000);
        }

        const fmtLabel = result.ext === 'mp3' ? '320kbps MP3' : 'WebM 오디오';
        showToast(
          recordedTrackLog.length
            ? `믹스셋(${fmtLabel}) + 타임스탬프 트랙리스트(.txt) 저장 완료!`
            : `믹스셋 녹음본(${fmtLabel}) 다운로드가 완료되었습니다!`
        );
      }
    } catch (err) {
      showToast(`녹음 저장 실패: ${err.message}`);
      btnMixRec.classList.remove('recording');
      recLabelEl.textContent = 'REC 믹스 녹음';
    } finally {
      btnMixRec.disabled = false;
    }
  }
});

// ==================== YOUTUBE API INIT ====================
window.onYouTubeIframeAPIReady = () => {
  deckA.initYouTubePlayer();
  deckB.initYouTubePlayer();
};
if (window.YT && window.YT.Player) {
  deckA.initYouTubePlayer();
  deckB.initYouTubePlayer();
}

// ==================== SLIDE-UP LP CRATE DRAWER ====================
const btnCrateToggle = document.getElementById('btn-toggle-crate');
const crateSection = document.getElementById('crate-section');
const crateBackdrop = document.getElementById('crate-backdrop');
const crateBtnLabel = document.getElementById('crate-btn-label');

function setCrateDrawerOpen(open) {
  crateSection.classList.toggle('open', open);
  crateBackdrop.hidden = !open;
  btnCrateToggle.classList.toggle('active', open);
  btnCrateToggle.setAttribute('aria-expanded', String(open));
}

btnCrateToggle.addEventListener('click', () => {
  setCrateDrawerOpen(!crateSection.classList.contains('open'));
});
document.getElementById('close-crate').addEventListener('click', () => setCrateDrawerOpen(false));
crateBackdrop.addEventListener('click', () => setCrateDrawerOpen(false));

let crateSearchQuery = '';
let crateSortMode = 'order'; // 'order' | 'match' | 'bpm'
let draggedCrateId = null;

const crateSearchInput = document.getElementById('crate-search-input');
const crateSortBtns = Array.from(document.querySelectorAll('.crate-sort-btn'));

if (crateSearchInput) {
  crateSearchInput.addEventListener('input', () => {
    crateSearchQuery = crateSearchInput.value.trim().toLowerCase();
    renderCrate();
  });
}
crateSortBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    crateSortMode = btn.dataset.sort || 'order';
    crateSortBtns.forEach((b) => b.classList.toggle('active', b === btn));
    renderCrate();
  });
});

function getActiveReferenceDeck() {
  if (!deckA || !deckB) return null;
  if (deckA.isPlaying && !deckB.isPlaying) return deckA;
  if (deckB.isPlaying && !deckA.isPlaying) return deckB;
  if (deckA.baseBpm) return deckA;
  if (deckB.baseBpm) return deckB;
  return null;
}

function scoreCrateCompatibility(item, refDeck) {
  if (!refDeck || !refDeck.getEffectiveBpm() || !item.bpm) return { score: 0, recommended: false };
  const refBpm = refDeck.getEffectiveBpm();
  let ratio = item.bpm / refBpm;
  if (ratio > 1.55) ratio /= 2;
  else if (ratio < 0.65) ratio *= 2;
  const bpmDiffPct = Math.abs(ratio - 1);
  const bpmGood = bpmDiffPct <= 0.085;
  const refCam = refDeck.getEffectiveCamelot();
  const keyGood = Boolean(refCam && item.camelot && isCamelotCompatible(refCam, item.camelot));
  let score = Math.max(0, 100 - bpmDiffPct * 400);
  if (keyGood) score += 35;
  const recommended = bpmGood && (!refCam || !item.camelot || keyGood);
  return { score, recommended, keyGood };
}

function renderCrate() {
  const listEl = document.getElementById('crate-list');
  const countEl = document.getElementById('crate-count');
  countEl.textContent = `${crateItems.length}장 보관 중`;
  if (crateBtnLabel) crateBtnLabel.textContent = `LP 보관함 (${crateItems.length})`;

  if (!crateItems.length) {
    listEl.innerHTML = `
      <div class="crate-empty">
        보관함이 비어 있습니다. <strong>유튜브 노래/재생목록 링크</strong>를 추가하거나 맥북의 <strong>MP3 파일</strong>을 담아보세요.
      </div>
    `;
    return;
  }

  const refDeck = getActiveReferenceDeck();
  let visible = crateItems.filter((it) => {
    if (!crateSearchQuery) return true;
    const hay = `${it.title || ''} ${it.artist || ''} ${it.bpm || ''} ${it.camelot || ''}`.toLowerCase();
    return hay.includes(crateSearchQuery);
  });

  if (crateSortMode === 'bpm') {
    visible = [...visible].sort((a, b) => (a.bpm || 999) - (b.bpm || 999));
  } else if (crateSortMode === 'match') {
    visible = [...visible].sort(
      (a, b) => scoreCrateCompatibility(b, refDeck).score - scoreCrateCompatibility(a, refDeck).score
    );
  }

  if (!visible.length) {
    listEl.innerHTML = `<div class="crate-empty">"${crateSearchQuery.replace(/[<>&"]/g, '')}" 검색 결과가 없습니다.</div>`;
    return;
  }

  const canDrag = crateSortMode === 'order' && !crateSearchQuery;
  listEl.innerHTML = '';

  for (const item of visible) {
    const compat = scoreCrateCompatibility(item, refDeck);
    const card = document.createElement('div');
    card.className = `crate-card${compat.recommended ? ' recommended' : ''}`;
    card.dataset.id = item.id;
    card.draggable = canDrag;

    if (canDrag) {
      card.addEventListener('dragstart', () => {
        draggedCrateId = item.id;
        card.classList.add('dragging');
      });
      card.addEventListener('dragend', () => {
        draggedCrateId = null;
        card.classList.remove('dragging');
      });
      card.addEventListener('dragover', (e) => {
        e.preventDefault();
        card.classList.add('drag-target');
      });
      card.addEventListener('dragleave', () => card.classList.remove('drag-target'));
      card.addEventListener('drop', async (e) => {
        e.preventDefault();
        card.classList.remove('drag-target');
        if (!draggedCrateId || draggedCrateId === item.id) return;
        const fromIdx = crateItems.findIndex((x) => x.id === draggedCrateId);
        const toIdx = crateItems.findIndex((x) => x.id === item.id);
        if (fromIdx < 0 || toIdx < 0) return;
        const [moved] = crateItems.splice(fromIdx, 1);
        crateItems.splice(toIdx, 0, moved);
        saveCrateToLocalStorage(crateItems);
        renderCrate();
        if (isServerlessHost) return;
        try {
          await fetch('/api/crate/reorder', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: crateItems.map((x) => x.id) })
          });
        } catch {}
      });
    }

    const sleeve = document.createElement('div');
    sleeve.className = 'crate-sleeve';
    if (item.thumbnail) sleeve.style.backgroundImage = `url("${item.thumbnail}")`;
    const pill = document.createElement('span');
    pill.className = 'crate-type-pill';
    pill.textContent = item.type === 'youtube' ? 'YT' : 'MP3';
    sleeve.appendChild(pill);

    const info = document.createElement('div');
    info.className = 'crate-info';
    const title = document.createElement('div');
    title.className = 'crate-title';
    title.title = item.title;
    if (compat.recommended) {
      const rec = document.createElement('span');
      rec.className = 'crate-rec-badge';
      rec.textContent = '추천';
      title.appendChild(rec);
    }
    title.appendChild(document.createTextNode(item.title));

    const sub = document.createElement('div');
    sub.className = 'crate-sub';
    const parts = [item.type === 'youtube' ? item.artist || 'YouTube' : item.artist || 'Local MP3'];
    if (item.bpm) parts.push(`${item.bpm} BPM`);
    if (item.camelot) parts.push(item.camelot);
    if (Array.isArray(item.hotCues) && item.hotCues.some((v) => v !== null)) parts.push('CUE 저장됨');
    sub.textContent = parts.join(' · ');
    info.append(title, sub);

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'crate-del-btn';
    btnDel.setAttribute('aria-label', '보관함에서 삭제');
    btnDel.title = '보관함에서 삭제';
    btnDel.innerHTML = `<svg class="ui-icon tiny" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
    btnDel.addEventListener('click', () => deleteCrateItem(item.id));

    const topRow = document.createElement('div');
    topRow.className = 'crate-card-top';
    topRow.append(sleeve, info, btnDel);

    const actions = document.createElement('div');
    actions.className = 'crate-actions';

    const btnA = document.createElement('button');
    btnA.type = 'button';
    btnA.className = 'load-deck-btn';
    btnA.textContent = 'DECK A';
    btnA.addEventListener('click', () => {
      setCrateDrawerOpen(false);
      loadCrateItemToDeck(item, deckA);
    });

    const btnPlA = document.createElement('button');
    btnPlA.type = 'button';
    btnPlA.className = 'load-deck-btn pl-add';
    btnPlA.textContent = '+A플리';
    btnPlA.title = 'Deck A 전용 플레이리스트에 추가';
    btnPlA.addEventListener('click', () => {
      addTrackToDeckPlaylist('A', item, { alsoSaveCrate: false });
    });

    const btnB = document.createElement('button');
    btnB.type = 'button';
    btnB.className = 'load-deck-btn';
    btnB.textContent = 'DECK B';
    btnB.addEventListener('click', () => {
      setCrateDrawerOpen(false);
      loadCrateItemToDeck(item, deckB);
    });

    const btnPlB = document.createElement('button');
    btnPlB.type = 'button';
    btnPlB.className = 'load-deck-btn pl-add';
    btnPlB.textContent = '+B플리';
    btnPlB.title = 'Deck B 전용 플레이리스트에 추가';
    btnPlB.addEventListener('click', () => {
      addTrackToDeckPlaylist('B', item, { alsoSaveCrate: false });
    });

    actions.append(btnA, btnPlA, btnB, btnPlB);
    card.append(topRow, actions);
    listEl.appendChild(card);
  }
}

async function loadCrateItemToDeck(item, deck, { silent = false } = {}) {
  const sharedOpts = {
    crateItemId: item.id || null,
    presetBpm: item.bpm || null,
    presetCamelot: item.camelot || null,
    presetMusicalKey: item.musicalKey || null,
    presetTrimDb: typeof item.trimDb === 'number' ? item.trimDb : null,
    presetHotCues: Array.isArray(item.hotCues) ? item.hotCues : null,
    presetMainCue: typeof item.mainCue === 'number' ? item.mainCue : 0
  };
  if (item.type === 'youtube' && item.videoId) {
    await deck.loadYouTubeUrl(item.videoId, {
      saveToCrate: false,
      presetTitle: item.title,
      ...sharedOpts
    });
  } else if (item.type === 'mp3' && item.url) {
    await deck.loadMp3FromUrl(item.url, item.title, {
      presetThumb: item.thumbnail || null,
      ...sharedOpts
    });
    if (!silent) {
      showToast(`Deck ${deck.id}에 "${item.title}" LP를 올렸습니다.`);
    }
  }
}

// ==================== MIXER HORIZONTAL SLIDERS + SOUND PRESETS ====================
const EQ_PRESETS = {
  flat: { name: '플랫 (원음)', high: 0, mid: 0, low: 0, color: { sub: 0, vocal: 0, air: 0, trim: 0 } },
  warm: { name: '저음 강화', high: 0, mid: 0, low: 6, color: { sub: 1.5, vocal: 0, air: 0, trim: -2.5 } },
  bass: { name: '베이스 강화', high: 0, mid: -2, low: 3, color: { sub: 6, vocal: 0, air: 0, trim: -3.5 } },
  vocal: { name: '보컬 강화', high: 1, mid: 3, low: -2, color: { sub: 0, vocal: 3.5, air: 1, trim: -2.5 } },
  treble: { name: '고음 강화', high: 6, mid: 0, low: 0, color: { sub: 0, vocal: 1, air: 3, trim: -2.5 } },
  club: { name: '클럽 (V자)', high: 3, mid: -1.5, low: 4, color: { sub: 3, vocal: 0, air: 1.5, trim: -3 } }
};
const sliderSetters = {};
const eqPresetAnims = { A: null, B: null };

function markEqPresetCustom(deckId) {
  document
    .querySelectorAll(`.eq-preset-btn[data-deck="${deckId}"]`)
    .forEach((b) => b.classList.remove('active'));
}

function applyEqPreset(deckId, key) {
  const preset = EQ_PRESETS[key];
  if (!preset) return;
  audioEngine.ensureContext();
  const deck = deckId === 'A' ? deckA : deckB;
  deck.setEqColor(preset.color);

  const ids = { high: `eq-high-${deckId}`, mid: `eq-mid-${deckId}`, low: `eq-low-${deckId}` };
  const from = {};
  for (const k of Object.keys(ids)) {
    from[k] = parseFloat(document.getElementById(ids[k]).value) || 0;
  }
  if (eqPresetAnims[deckId]) cancelAnimationFrame(eqPresetAnims[deckId]);
  const startMs = performance.now();
  const durMs = 320;
  const step = (now) => {
    const u = Math.min(1, (now - startMs) / durMs);
    const e = 1 - Math.pow(1 - u, 3);
    for (const k of Object.keys(ids)) {
      const v = from[k] + (preset[k] - from[k]) * e;
      sliderSetters[ids[k]](Math.round(v * 2) / 2);
    }
    eqPresetAnims[deckId] = u < 1 ? requestAnimationFrame(step) : null;
  };
  eqPresetAnims[deckId] = requestAnimationFrame(step);

  document.querySelectorAll(`.eq-preset-btn[data-deck="${deckId}"]`).forEach((b) => {
    b.classList.toggle('active', b.dataset.eqpreset === key);
  });
  showToast(`CH ${deckId === 'A' ? 1 : 2} · ${deckId} 사운드 프리셋: ${preset.name}`);
}

document.querySelectorAll('.eq-preset-btn').forEach((btn) => {
  btn.addEventListener('click', () => applyEqPreset(btn.dataset.deck, btn.dataset.eqpreset));
});
function formatDb(val) {
  if (Math.abs(val) < 0.25) return '0dB';
  return `${val > 0 ? '+' : ''}${Math.round(val)}dB`;
}

function formatFilter(val) {
  if (Math.abs(val) < 0.06) return 'OFF';
  if (val < 0) return `LPF ${Math.round(Math.abs(val) * 100)}%`;
  return `HPF ${Math.round(val * 100)}%`;
}

function initMixerSliders() {
  const sliderConfigs = [
    {
      id: 'slider-master',
      valId: 'val-master',
      format: (v) => `${Math.round(v * 100)}%`,
      apply: (v) => {
        audioEngine.setMasterVolume(v);
        deckA._applyOutputGains();
        deckB._applyOutputGains();
      }
    },
    {
      id: 'slider-crackle',
      valId: 'val-crackle',
      format: (v) => `${Math.round(v * 100)}%`,
      apply: (v) => audioEngine.setCrackleLevel(v)
    },
    { id: 'eq-high-A', valId: 'val-high-A', snapZero: 0.6, format: formatDb, apply: (v) => deckA.setEQ({ high: v }) },
    { id: 'eq-mid-A', valId: 'val-mid-A', snapZero: 0.6, format: formatDb, apply: (v) => deckA.setEQ({ mid: v }) },
    { id: 'eq-low-A', valId: 'val-low-A', snapZero: 0.6, format: formatDb, apply: (v) => deckA.setEQ({ low: v }) },
    { id: 'filter-A', valId: 'val-filter-A', snapZero: 0.05, format: formatFilter, apply: (v) => deckA.setEQ({ filter: v }) },
    { id: 'eq-high-B', valId: 'val-high-B', snapZero: 0.6, format: formatDb, apply: (v) => deckB.setEQ({ high: v }) },
    { id: 'eq-mid-B', valId: 'val-mid-B', snapZero: 0.6, format: formatDb, apply: (v) => deckB.setEQ({ mid: v }) },
    { id: 'eq-low-B', valId: 'val-low-B', snapZero: 0.6, format: formatDb, apply: (v) => deckB.setEQ({ low: v }) },
    { id: 'filter-B', valId: 'val-filter-B', snapZero: 0.05, format: formatFilter, apply: (v) => deckB.setEQ({ filter: v }) }
  ];

  sliderConfigs.forEach((cfg) => {
    const input = document.getElementById(cfg.id);
    const valEl = document.getElementById(cfg.valId);
    if (!input || !valEl) return;

    const def = parseFloat(input.dataset.default || '0');
    const update = () => {
      let val = parseFloat(input.value);
      if (cfg.snapZero && Math.abs(val) < cfg.snapZero) {
        val = 0;
        input.value = '0';
      }
      valEl.textContent = cfg.format(val);
      cfg.apply(val);
    };

    input.addEventListener('pointerdown', () => audioEngine.ensureContext());
    const eqMatch = cfg.id.match(/^eq-(?:high|mid|low)-(A|B)$/);
    input.addEventListener('input', () => {
      update();
      if (eqMatch) markEqPresetCustom(eqMatch[1]);
    });
    input.addEventListener('dblclick', () => {
      input.value = String(def);
      update();
      if (eqMatch) markEqPresetCustom(eqMatch[1]);
    });
    sliderSetters[cfg.id] = (v) => {
      input.value = String(v);
      update();
    };
    update();
  });
}

const volSliderA = document.getElementById('vol-A');
const volSliderB = document.getElementById('vol-B');

volSliderA.addEventListener('input', () => deckA.setChannelVolume(parseFloat(volSliderA.value)));
volSliderB.addEventListener('input', () => deckB.setChannelVolume(parseFloat(volSliderB.value)));

// ==================== PRO DJ AUTO-MIX ENGINE (PHRASING · 3-BAND EQ · LOOP · ECHO · STEMS · HARMONIC) ====================
const PHRASE_BARS = [4, 8, 16]; // 4마디(16박) · 8마디(32박) · 16마디(64박)
const FALLBACK_SECS = [6, 10, 16];
let fadeDurIdx = 1; // Default 8마디 (32박) standard phrasing
let autoDjEnabled = false;
let crateQueueCursor = 0;
let isAutoPreloading = false;
let activeTransition = null;
const autoDjPlayedIds = new Set();

const btnAutoDj = document.getElementById('btn-auto-dj');
const btnFadeDur = document.getElementById('btn-fade-dur');
const btnAutoToA = document.getElementById('auto-to-A');
const btnAutoToB = document.getElementById('auto-to-B');

const MIX_STYLES = [
  { id: 'smart', label: '스마트 자동', desc: 'BPM·카멜롯 키·아웃트로·AI 스템을 분석해 최적 기법 자동 선택' },
  { id: 'longblend', label: '롱 블렌드', desc: '8·16마디 3-Band EQ(MID 공간 + 베이스 스왑)' },
  { id: 'filter', label: '필터 전환', desc: 'HPF 하이패스 스윕 + 빠른 4마디 전환' },
  { id: 'loop', label: '루프 믹스', desc: '이전 곡 4마디 아웃트로 루프 + 보컬 덕킹 블렌드' },
  { id: 'echo', label: '에코 아웃', desc: '3/4박 에코 테일 후 새 곡 첫 박 드롭 (BPM 차이 클 때 최적)' },
  { id: 'wash', label: '워시 아웃', desc: '클럽 리버브 + HPF 공간감 페이드아웃' }
];
let mixStyleIdx = 0;
let xfadeCurve = 'smooth'; // 'smooth' | 'sharp'

const btnMixStyle = document.getElementById('btn-mix-style');
const btnAutoGain = document.getElementById('btn-auto-gain');
const btnXfadeCurve = document.getElementById('btn-xfade-curve');
const limiterLedEl = document.getElementById('limiter-led');
const autodjHudEl = document.getElementById('autodj-phase-hud');
const autodjPhaseLabelEl = document.getElementById('autodj-phase-label');
const autodjProgressEl = document.getElementById('autodj-progress-bar');

function setAutoDjHud(visible, label = '', progress = 0) {
  if (autodjHudEl) autodjHudEl.hidden = !visible;
  if (autodjProgressEl) {
    autodjProgressEl.hidden = !visible;
    autodjProgressEl.style.width = `${Math.max(0, Math.min(100, progress * 100)).toFixed(1)}%`;
  }
  if (visible && autodjPhaseLabelEl && label) autodjPhaseLabelEl.textContent = label;
}

if (btnMixStyle) {
  btnMixStyle.addEventListener('click', () => {
    mixStyleIdx = (mixStyleIdx + 1) % MIX_STYLES.length;
    const st = MIX_STYLES[mixStyleIdx];
    btnMixStyle.textContent = st.label;
    btnMixStyle.classList.toggle('active', st.id === 'smart');
    saveSessionPatch({ mixStyle: st.id });
    showToast(`오토믹스 기법: ${st.label} — ${st.desc}`);
  });
}

if (btnAutoGain) {
  btnAutoGain.addEventListener('click', () => {
    const next = !audioEngine.autoGainEnabled;
    audioEngine.setAutoGainEnabled(next);
    btnAutoGain.classList.toggle('active', next);
    btnAutoGain.setAttribute('aria-pressed', String(next));
    saveSessionPatch({ autoGain: next });
    showToast(next ? 'AUTO GAIN 켜짐 — 유튜브/MP3 트랙 간 음량을 자동 평준화합니다' : 'AUTO GAIN 꺼짐');
  });
}

if (btnXfadeCurve) {
  btnXfadeCurve.addEventListener('click', () => {
    xfadeCurve = xfadeCurve === 'smooth' ? 'sharp' : 'smooth';
    btnXfadeCurve.textContent = xfadeCurve === 'smooth' ? '스무스' : '빠른컷';
    btnXfadeCurve.classList.toggle('active', xfadeCurve === 'sharp');
    saveSessionPatch({ xfadeCurve });
    applyCrossfader(parseFloat(crossfaderEl.value || '0'));
    showToast(
      xfadeCurve === 'smooth'
        ? '크로스페이더 커브: 스무스 (Equal-Power 믹스)'
        : '크로스페이더 커브: 빠른 컷 (스크래치·힙합 컷)'
    );
  });
}

function applyCrossfader(val) {
  const x = Math.max(-1, Math.min(1, val));
  crossfaderEl.value = String(x);
  let gainA;
  let gainB;
  if (xfadeCurve === 'sharp') {
    gainA = x <= 0.72 ? 1.0 : Math.max(0, (1 - x) / 0.28);
    gainB = x >= -0.72 ? 1.0 : Math.max(0, (1 + x) / 0.28);
  } else {
    gainA = x <= 0 ? 1.0 : Math.cos(x * Math.PI * 0.5);
    gainB = x >= 0 ? 1.0 : Math.cos(-x * Math.PI * 0.5);
  }
  deckA.setCrossGain(gainA);
  deckB.setCrossGain(gainB);
  updateNowSpinningStand();
}

function cancelAutoFade() {
  transitionToken++;
  if (activeTransition) {
    activeTransition.fromDeck.releaseAutoOutroLoop();
    activeTransition = null;
    deckA.setFadeEnvelope(1.0, 0);
    deckB.setFadeEnvelope(1.0, 0);
    audioEngine.setDeckFxSend('A', { echo: 0, reverb: 0 });
    audioEngine.setDeckFxSend('B', { echo: 0, reverb: 0 });
    setAutoDjHud(false);
    applyCrossfader(parseFloat(crossfaderEl.value));
  }
  btnAutoToA.classList.remove('active');
  btnAutoToB.classList.remove('active');
}

crossfaderEl.addEventListener('input', () => {
  cancelAutoFade();
  applyCrossfader(parseFloat(crossfaderEl.value));
});

document.getElementById('xfade-center').addEventListener('click', () => {
  cancelAutoFade();
  applyCrossfader(0);
});

// Harmonic + BPM-aware Crate Queue Picker (Camelot Wheel 8A->8A / ±1 / 8A<->8B + ±10% BPM)
function pickNextCrateItem(excludeTitle = '', refDeck = null) {
  if (!crateItems.length) return null;
  let candidates = crateItems.filter((it) => it.title !== excludeTitle && !autoDjPlayedIds.has(it.id));
  if (!candidates.length) {
    autoDjPlayedIds.clear();
    candidates = crateItems.filter((it) => it.title !== excludeTitle);
  }
  if (!candidates.length) candidates = crateItems;

  if (refDeck && (refDeck.getEffectiveBpm() || refDeck.getEffectiveCamelot())) {
    let best = null;
    let bestScore = -1;
    for (const item of candidates) {
      const c = scoreCrateCompatibility(item, refDeck);
      if (c.score > bestScore) {
        bestScore = c.score;
        best = item;
      }
    }
    if (best && bestScore >= 45) {
      autoDjPlayedIds.add(best.id);
      return best;
    }
  }

  for (let tries = 0; tries < crateItems.length; tries++) {
    const item = crateItems[crateQueueCursor % crateItems.length];
    crateQueueCursor = (crateQueueCursor + 1) % crateItems.length;
    if (candidates.some((c) => c.id === item.id)) {
      autoDjPlayedIds.add(item.id);
      return item;
    }
  }
  const fallback = candidates[0] || crateItems[0];
  if (fallback) autoDjPlayedIds.add(fallback.id);
  return fallback;
}

// ---- Pro DJ Transition Engine: 8/16-Bar Phrasing · MID Space & Vocal Ducking · Bass Swap · Outro Loop · Echo Drop · Stems ----
const BASS_KILL_DB = -26;
let transitionToken = 0;

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}
function smoothstep(v) {
  const x = clamp01(v);
  return x * x * (3 - 2 * x);
}
function seg(t, a, b) {
  return clamp01((t - a) / (b - a));
}
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}

function alignToBeatGrid(deck, sec) {
  if (!deck.baseBpm) return sec;
  const beat = 60 / deck.baseBpm;
  const off = deck.beatOffset || 0;
  const k = Math.ceil((sec - off - 0.01) / beat);
  return Math.max(0, off + k * beat);
}

function getOutgoingOutroPoint(deck) {
  const dur = deck.getDuration() || 0;
  // Respect user Hot Cue 3 if placed in final 35% of the track as an Outro Mix-Out Cue
  if (dur > 20 && deck.hotCues && deck.hotCues[2] !== null && deck.hotCues[2] > dur * 0.6) {
    return deck.hotCues[2];
  }
  if (deck.outroSec && deck.outroSec > 10) return deck.outroSec;
  return dur;
}

function getIncomingCuePoint(deck) {
  if (deck.mainCue && deck.mainCue > 0.5) return deck.mainCue;
  if (deck.hotCues && deck.hotCues[0] !== null && deck.hotCues[0] > 0.2) return deck.hotCues[0];
  const cur = deck.getCurrentTime();
  if (cur < 0.5 && deck.introSec > 0.25) return deck.introSec;
  return cur;
}

// Reads BPM, Camelot Key, Outro Length, and 4-Stem readiness to choose the ideal DJ transition
function getMixPlan(fromDeck, toDeck) {
  const desiredBars = PHRASE_BARS[fadeDurIdx] || 8;
  const fallbackSec = FALLBACK_SECS[fadeDurIdx] || 10;
  const preferred = MIX_STYLES[mixStyleIdx].id;
  const fromBpm = fromDeck.isPlaying ? fromDeck.getEffectiveBpm() : null;

  if (!fromDeck.isPlaying) {
    return {
      style: 'fadein',
      bars: 0,
      beats: 0,
      durationSec: Math.min(fallbackSec, 6),
      fromBpm: null,
      harmonic: false,
      reason: '단독 페이드인'
    };
  }

  const fromCam = fromDeck.getEffectiveCamelot();
  const toCam = toDeck.getEffectiveCamelot();
  const hasBothKeys = Boolean(fromCam && toCam);
  const harmonic = hasBothKeys ? isCamelotCompatible(fromCam, toCam) : true;
  const keyTag = hasBothKeys ? (harmonic ? `${fromCam}→${toCam} 하모닉` : `${fromCam}→${toCam} 키 차이`) : '';

  let bpmCompatible = false;
  let bpmDiff = Infinity;
  if (fromBpm && toDeck.baseBpm) {
    const toBase = toDeck.baseBpm * (toDeck.rpm === 45 ? 1.25 : 1.0);
    let matchedTo = toBase;
    if (fromBpm / toBase > 1.55) matchedTo = toBase * 2;
    else if (fromBpm / toBase < 0.65) matchedTo = toBase / 2;
    bpmDiff = Math.abs(fromBpm - matchedTo);
    const ratio = fromBpm / matchedTo;
    bpmCompatible = bpmDiff < 10 && ratio >= 0.88 && ratio <= 1.13;
  }

  // Compute remaining outro headroom on outgoing deck
  const dur = fromDeck.getDuration() || 0;
  const cur = fromDeck.getCurrentTime() || 0;
  const outroPt = getOutgoingOutroPoint(fromDeck);
  const remainToOutro = dur > 0 ? Math.max(0, outroPt - cur) : 30;
  const desiredSecAtBpm = fromBpm ? (desiredBars * 4 * 60) / fromBpm : fallbackSec;

  // Resolve chosen style
  let style = preferred;
  let reason = '';

  if (preferred === 'smart') {
    if (!bpmCompatible) {
      style = 'echo';
      reason = Number.isFinite(bpmDiff) ? `BPM 차 ${bpmDiff.toFixed(1)} · 에코 아웃 자동 선택` : '에코 아웃 자동 선택';
    } else if (toDeck.has4Stems || fromDeck.has4Stems) {
      style = 'stem';
      reason = `4-Stem 드럼·보컬 스왑${keyTag ? ` · ${keyTag}` : ''}`;
    } else if (remainToOutro > 3.5 && remainToOutro < Math.min(desiredSecAtBpm * 0.85, 14)) {
      style = 'loop';
      reason = '짧은 아웃트로 감지 · 4마디 루프 자동 전개';
    } else if (harmonic) {
      style = 'longblend';
      reason = keyTag ? `${keyTag} · EQ 롱 블렌드` : 'EQ 롱 블렌드';
    } else {
      style = 'filter';
      reason = `${keyTag} · 빠른 HPF 필터 전환`;
    }
  } else {
    if ((style === 'longblend' || style === 'loop') && !bpmCompatible) {
      style = 'echo';
      reason = `BPM 차 ${Number.isFinite(bpmDiff) ? bpmDiff.toFixed(1) : '큼'} · 에코 아웃으로 안전 전환`;
    } else {
      reason = MIX_STYLES[mixStyleIdx].label;
    }
  }

  if (style === 'echo') {
    const echoBeats = fromBpm ? 8 : 0; // ~2 bars echo swell + Beat-1 drop
    const durSec = fromBpm ? Math.max(3.6, Math.min(6.5, (echoBeats * 60) / fromBpm)) : 4.5;
    return { style: 'echo', bars: 2, beats: echoBeats, durationSec: durSec, fromBpm, harmonic, reason };
  }

  if (style === 'wash') {
    return { style: 'wash', bars: 4, beats: 16, durationSec: Math.max(6, Math.min(fallbackSec, 12)), fromBpm, harmonic, reason };
  }

  if (style === 'filter') {
    const bars = Math.min(desiredBars, 4); // Keep filter transitions punchy (4 bars)
    const beats = bars * 4;
    const durSec = fromBpm ? (beats * 60) / fromBpm : 6;
    return { style: 'filter', bars, beats, durationSec: durSec, fromBpm, harmonic, bpmCompatible, reason };
  }

  if (style === 'loop') {
    const bars = Math.min(desiredBars, 8);
    const beats = bars * 4;
    const durSec = fromBpm ? (beats * 60) / fromBpm : 8;
    return { style: 'loop', bars, beats, durationSec: durSec, fromBpm, harmonic, bpmCompatible: true, reason };
  }

  if (style === 'stem') {
    const bars = Math.min(desiredBars, 8);
    const beats = bars * 4;
    const durSec = fromBpm ? (beats * 60) / fromBpm : 10;
    return { style: 'stem', bars, beats, durationSec: durSec, fromBpm, harmonic, bpmCompatible: true, reason };
  }

  // 'longblend' (8-bar / 16-bar EQ mixing with MID pocket & Bass Swap)
  const bars = desiredBars;
  const beats = bars * 4;
  const durSec = fromBpm ? (beats * 60) / fromBpm : fallbackSec;
  return { style: 'longblend', bars, beats, durationSec: durSec, fromBpm, harmonic, bpmCompatible: true, reason };
}

async function startSmartTransition(targetDeckId, { isAutoDj = false } = {}) {
  cancelAutoFade();
  audioEngine.ensureContext();
  const myToken = ++transitionToken;

  const toDeck = targetDeckId === 'A' ? deckA : deckB;
  const fromDeck = targetDeckId === 'A' ? deckB : deckA;
  const targetX = targetDeckId === 'A' ? -1 : 1;
  const btn = targetDeckId === 'A' ? btnAutoToA : btnAutoToB;

  if (toDeck.mode === 'empty' && !toDeck.isLoading) {
    const nextItem = pickNextTrackForDeck(toDeck.id, fromDeck.trackTitle, fromDeck);
    if (nextItem) {
      await loadCrateItemToDeck(nextItem, toDeck, { silent: true });
    } else {
      showToast(`Deck ${toDeck.id}에 곡을 올리거나 플레이리스트·LP 보관함에 곡을 추가해 주세요.`);
      return;
    }
  }
  if (toDeck.mode === 'empty' || toDeck.isLoading || myToken !== transitionToken) return;

  btn.classList.add('active');
  if (tempoGlide && tempoGlide.deck === toDeck) tempoGlide = null;

  // Pre-check Gain(Trim), BPM, and Camelot Key before entering the mix
  if (fromDeck.isPlaying && !toDeck.isPlaying) {
    const jobs = [];
    if (!toDeck.baseBpm) jobs.push(toDeck.analyzeBpm({ silent: true }));
    if (!fromDeck.baseBpm) jobs.push(fromDeck.analyzeBpm({ silent: true }));
    if (jobs.length) await withTimeout(Promise.all(jobs), 3500);
    if (myToken !== transitionToken) return;
  }

  // Ensure Auto-Gain trim is applied before fader rises
  audioEngine.setDeckAutoGainDb(toDeck.id, toDeck.autoGainDb || 0);

  const plan = getMixPlan(fromDeck, toDeck);
  const isBeatmatchedStyle = ['longblend', 'filter', 'loop', 'stem'].includes(plan.style);
  const style = toDeck.isPlaying ? 'filter' : plan.style;
  const restoreRate = toDeck.pitchRate;

  if (isBeatmatchedStyle && plan.fromBpm && plan.bpmCompatible !== false) {
    toDeck.matchToTargetBpm(plan.fromBpm);
  }

  let cueSec = toDeck.getCurrentTime();
  if (!toDeck.isPlaying) {
    const baseCue = getIncomingCuePoint(toDeck);
    cueSec = isBeatmatchedStyle ? alignToBeatGrid(toDeck, baseCue) : baseCue;
    toDeck.seekTo(cueSec);
    toDeck.setCrossGain(1.0);
    if (style === 'echo') {
      // Echo Out holds incoming track cued at 100% ready for crisp Beat-1 drop after echo tail!
      toDeck.setFadeEnvelope(0, 0);
    } else if (style === 'fadein') {
      toDeck.setFadeEnvelope(0, -8);
    } else {
      toDeck.setFadeEnvelope(0, BASS_KILL_DB, {
        midCutDb: -4,
        highCutDb: -9,
        filter: style === 'wash' ? 0.35 : 0
      });
    }
  }

  // Arm on the outgoing track's next bar downbeat ("1") for tight phrasing
  let startAtFromTime = null;
  if ((isBeatmatchedStyle || style === 'echo') && fromDeck.baseBpm) {
    const barLen = (4 * 60) / fromDeck.baseBpm;
    const off = fromDeck.beatOffset || 0;
    const t = fromDeck.getCurrentTime();
    startAtFromTime = off + Math.ceil((t - off + 0.08) / barLen) * barLen;
  }

  activeTransition = {
    toDeck,
    fromDeck,
    targetX,
    btn,
    isAutoDj,
    style,
    plan,
    cueSec,
    restoreRate,
    startX: parseFloat(crossfaderEl.value),
    startInGain: toDeck.isPlaying ? toDeck.crossGain * toDeck.fadeEnv : 0,
    startOutGain: fromDeck.isPlaying ? Math.max(0.05, fromDeck.crossGain * fromDeck.fadeEnv) : 0,
    phase: startAtFromTime !== null ? 'armed' : 'mixing',
    startAtFromTime,
    armedAtMs: performance.now(),
    startMs: 0,
    durationMs: plan.durationSec * 1000,
    phaseAligned: false,
    echoDropped: false
  };
  if (activeTransition.phase === 'mixing') beginTransitionMix(activeTransition);

  const label = isAutoDj ? 'AUTO DJ' : `Deck ${toDeck.id}`;
  const barInfo = plan.bars ? `${plan.bars}마디(${plan.beats}박)` : `${plan.durationSec.toFixed(0)}초`;
  showToast(`${label} · ${plan.reason} [${barInfo}] → ${toDeck.trackTitle}`);
}

function beginTransitionMix(tr) {
  tr.phase = 'mixing';
  tr.startMs = performance.now();

  if (tr.style === 'loop' && tr.fromDeck.isPlaying) {
    tr.fromDeck.engageAutoOutroLoop(16); // Lock clean 4-bar outro loop bed
  }

  // In Echo Out, hold toDeck cued until outgoing track fades into echo tail, then drop cleanly on Beat 1!
  if (tr.style !== 'echo' && !tr.toDeck.isPlaying) {
    if (['longblend', 'filter', 'loop', 'stem'].includes(tr.style)) {
      tr.toDeck.seekTo(tr.cueSec);
    }
    tr.toDeck.play();
  }
}

function stepTempoGlide(nowMs) {
  if (!tempoGlide) return;
  const g = tempoGlide;
  if (g.deck.mode === 'empty') {
    tempoGlide = null;
    return;
  }
  const u = clamp01((nowMs - g.startMs) / g.durMs);
  g.deck.setPitch(g.from + (g.to - g.from) * smoothstep(u), { fromSync: true });
  if (u >= 1) tempoGlide = null;
}

function stepSmartTransition(nowMs) {
  if (!activeTransition) {
    stepTempoGlide(nowMs);
    return;
  }
  const tr = activeTransition;

  if (tr.phase === 'armed') {
    setAutoDjHud(true, `AUTO DJ · 다음 마디 1박 대기 (${tr.plan.reason})`, 0.04);
    const ft = tr.fromDeck.getCurrentTime();
    if (!tr.fromDeck.isPlaying || ft >= tr.startAtFromTime - 0.012 || nowMs - tr.armedAtMs > 6000) {
      beginTransitionMix(tr);
    } else {
      return;
    }
  }

  const t = clamp01((nowMs - tr.startMs) / tr.durationMs);

  // Fine beat-grid phase nudge right after incoming record starts spinning
  if (
    ['longblend', 'filter', 'loop', 'stem'].includes(tr.style) &&
    tr.plan.bpmCompatible !== false &&
    !tr.phaseAligned &&
    nowMs - tr.startMs > 380 &&
    tr.toDeck.isPlaying
  ) {
    tr.phaseAligned = true;
    const fromBpm = tr.fromDeck.getEffectiveBpm();
    if (tr.fromDeck.isPlaying && fromBpm) {
      tr.toDeck.matchToTargetBpm(fromBpm, { phaseRefDeck: tr.fromDeck });
    }
  }

  let inEnv = 1;
  let inLow = 0;
  let inMid = 0;
  let inHigh = 0;
  let inFilter = 0;
  let inVocalScale = 1.0;
  let inStemScale = null;

  let outEnv = 0;
  let outLow = 0;
  let outMid = 0;
  let outHigh = 0;
  let outFilter = 0;
  let outVocalScale = 1.0;
  let outStemScale = null;
  let outEcho = 0;
  let outReverb = 0;
  let echoBeatFactor = 0.5; // 1/2 beat default; 0.75 (3/4 beat) for Echo Out
  let hudLabel = tr.plan.reason || 'AUTO DJ 전환 중';

  if (tr.style === 'longblend' || tr.style === 'loop') {
    // 8/16-bar Pro EQ Mix: LOW cut entry -> MID space & vocal ducking -> Downbeat Bass Swap -> HPF exit
    inEnv = tr.startInGain + (1 - tr.startInGain) * smoothstep(seg(t, 0, 0.35));
    inHigh = -9 * (1 - smoothstep(seg(t, 0.05, 0.42)));
    inMid = -4 * (1 - smoothstep(seg(t, 0.22, 0.56)));
    inLow = BASS_KILL_DB * (1 - seg(t, 0.49, 0.54));

    outMid = -5.5 * smoothstep(seg(t, 0.22, 0.52));
    outVocalScale = tr.style === 'loop' ? 0.28 : 1 - 0.65 * smoothstep(seg(t, 0.28, 0.62));
    outLow = BASS_KILL_DB * seg(t, 0.49, 0.54);
    outEnv = Math.cos(seg(t, 0.58, 1.0) * Math.PI * 0.5);
    outFilter = 0.38 * smoothstep(seg(t, 0.58, 1.0));
    outHigh = -7 * smoothstep(seg(t, 0.72, 1.0));

    const prefix = tr.style === 'loop' ? '4마디 루프' : `${tr.plan.bars}마디 블렌드`;
    if (t < 0.48) hudLabel = `${prefix} · MID 공간 & 보컬 정리`;
    else if (t < 0.58) hudLabel = `${prefix} · 베이스 스왑!`;
    else hudLabel = `${prefix} · 하이패스 페이드아웃`;
  } else if (tr.style === 'filter') {
    // Crisp 4-bar HPF Filter Transition (ideal for key changes or quick cuts)
    inEnv = tr.startInGain + (1 - tr.startInGain) * smoothstep(seg(t, 0.08, 0.44));
    inMid = -3 * (1 - smoothstep(seg(t, 0.15, 0.45)));
    inLow = BASS_KILL_DB * (1 - seg(t, 0.40, 0.46));

    outFilter = 0.62 * smoothstep(seg(t, 0.06, 0.88));
    outLow = -22 * smoothstep(seg(t, 0.15, 0.46));
    outMid = -6 * smoothstep(seg(t, 0.22, 0.55));
    outVocalScale = 1 - 0.75 * smoothstep(seg(t, 0.18, 0.52));
    outEnv = Math.cos(seg(t, 0.44, 1.0) * Math.PI * 0.5);
    hudLabel = t < 0.46 ? 'HPF 필터 스윕 진입' : '필터 컷 · 새 곡 전개';
  } else if (tr.style === 'stem') {
    // 4-Stem DJ Swap: incoming Drums first -> outgoing Vocals duck -> Bass Swap -> incoming Vocals drop
    inEnv = smoothstep(seg(t, 0, 0.25));
    if (tr.toDeck.has4Stems) {
      inStemScale = {
        drums: smoothstep(seg(t, 0, 0.32)),
        other: 0.25 + 0.75 * smoothstep(seg(t, 0.18, 0.62)),
        bass: seg(t, 0.49, 0.54),
        vocals: seg(t, 0.54, 0.64)
      };
    } else {
      inLow = BASS_KILL_DB * (1 - seg(t, 0.49, 0.54));
      inVocalScale = seg(t, 0.50, 0.65);
    }

    outEnv = Math.cos(seg(t, 0.60, 1.0) * Math.PI * 0.5);
    if (tr.fromDeck.has4Stems) {
      outStemScale = {
        vocals: 1 - smoothstep(seg(t, 0.18, 0.48)),
        bass: 1 - seg(t, 0.49, 0.54),
        other: 1 - 0.6 * smoothstep(seg(t, 0.45, 0.85)),
        drums: 1 - smoothstep(seg(t, 0.65, 1.0))
      };
    } else {
      outVocalScale = 1 - smoothstep(seg(t, 0.18, 0.50));
      outLow = BASS_KILL_DB * seg(t, 0.49, 0.54);
      outFilter = 0.35 * smoothstep(seg(t, 0.60, 1.0));
    }

    if (t < 0.48) hudLabel = '4-STEM · 드럼 레이어 & 보컬 정리';
    else if (t < 0.60) hudLabel = '4-STEM · 베이스 & 보컬 스왑!';
    else hudLabel = '4-STEM · 아웃트로 정리';
  } else if (tr.style === 'echo') {
    // Pro Echo Out (3/4-beat delay tail on outgoing -> dry cut -> Beat-1 crisp drop on incoming!)
    echoBeatFactor = 0.75;
    outEcho = (t < 0.46 ? smoothstep(seg(t, 0.05, 0.34)) : 1 - smoothstep(seg(t, 0.46, 0.62))) * tr.fromDeck.channelVol;
    outEnv = Math.cos(seg(t, 0.18, 0.46) * Math.PI * 0.5);
    outLow = -24 * smoothstep(seg(t, 0.10, 0.38));
    outFilter = 0.28 * smoothstep(seg(t, 0.15, 0.46));

    if (t >= 0.44 && !tr.echoDropped) {
      tr.echoDropped = true;
      if (!tr.toDeck.isPlaying) {
        tr.toDeck.seekTo(tr.cueSec);
        tr.toDeck.play();
      }
    }
    inEnv = t < 0.44 ? 0 : smoothstep(seg(t, 0.44, 0.56));
    hudLabel = t < 0.44 ? '3/4박 에코 아웃 테일 빌드' : '에코 잔향 위 새 곡 첫 박 드롭!';
  } else if (tr.style === 'wash') {
    outReverb = (t < 0.84 ? smoothstep(seg(t, 0.05, 0.52)) : 1 - smoothstep(seg(t, 0.84, 1.0))) * tr.fromDeck.channelVol;
    outFilter = 0.56 * smoothstep(seg(t, 0.15, 0.90));
    outMid = -4.5 * smoothstep(seg(t, 0.25, 0.65));
    outVocalScale = 1 - 0.6 * smoothstep(seg(t, 0.25, 0.65));
    outEnv = Math.cos(seg(t, 0.32, 0.96) * Math.PI * 0.5);
    inEnv = tr.startInGain + (1 - tr.startInGain) * smoothstep(seg(t, 0.24, 0.80));
    inLow = -16 * (1 - smoothstep(seg(t, 0.44, 0.80)));
    hudLabel = '클럽 리버브 워시 아웃';
  } else {
    inEnv = Math.sin(t * Math.PI * 0.5);
    inLow = -8 * (1 - seg(t, 0, 0.65));
    hudLabel = '부드러운 페이드인';
  }

  outEnv *= tr.startOutGain;
  setAutoDjHud(true, `AUTO DJ · ${hudLabel}`, t);

  const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  crossfaderEl.value = String(tr.startX + (tr.targetX - tr.startX) * eased);

  tr.toDeck.setCrossGain(1.0);
  tr.toDeck.setFadeEnvelope(inEnv, inLow, {
    midCutDb: inMid,
    highCutDb: inHigh,
    filter: inFilter,
    vocalScale: inVocalScale,
    stemScale: inStemScale
  });

  if (tr.fromDeck.isPlaying) {
    tr.fromDeck.setCrossGain(1.0);
    tr.fromDeck.setFadeEnvelope(outEnv, outLow, {
      midCutDb: outMid,
      highCutDb: outHigh,
      filter: outFilter,
      vocalScale: outVocalScale,
      stemScale: outStemScale
    });
    const echoTimeSec = tr.plan.fromBpm
      ? Math.max(0.16, Math.min(0.62, (60 / tr.plan.fromBpm) * echoBeatFactor))
      : 0.32;
    audioEngine.setDeckFxSend(tr.fromDeck.id, { echo: outEcho, echoTimeSec, reverb: outReverb });
  }
  updateNowSpinningStand();

  if (t >= 1) {
    tr.btn.classList.remove('active');
    tr.fromDeck.releaseAutoOutroLoop();
    audioEngine.setDeckFxSend(tr.fromDeck.id, { echo: 0, reverb: 0 });
    audioEngine.setDeckFxSend(tr.toDeck.id, { echo: 0, reverb: 0 });
    setAutoDjHud(false);
    if (tr.fromDeck.isPlaying) {
      tr.fromDeck.pause();
      if (tr.isAutoDj) tr.fromDeck.seekTo(0);
    }
    deckA.setFadeEnvelope(1.0, 0);
    deckB.setFadeEnvelope(1.0, 0);
    activeTransition = null;
    applyCrossfader(tr.targetX);

    // Slowly glide pitch back to natural tempo over ~16 bars (unless BPM Lock is active)
    if (
      ['longblend', 'filter', 'loop', 'stem'].includes(tr.style) &&
      !bpmLinkLocked &&
      Math.abs(tr.toDeck.pitchRate - tr.restoreRate) > 0.003
    ) {
      tempoGlide = {
        deck: tr.toDeck,
        from: tr.toDeck.pitchRate,
        to: tr.restoreRate,
        startMs: nowMs,
        durMs: 24000
      };
    }
  }
}

async function tickAutoDjScheduler() {
  if (!autoDjEnabled || activeTransition) return;

  const x = parseFloat(crossfaderEl.value || '0');
  let activeDeck = null;
  if (deckA.isPlaying && (!deckB.isPlaying || x <= 0)) activeDeck = deckA;
  else if (deckB.isPlaying) activeDeck = deckB;

  if (!activeDeck) return;
  if (activeDeck.loopBeats > 0 && !activeDeck.autoLoopActive) return; // Respect active manual beat loop

  const dur = activeDeck.getDuration();
  const cur = activeDeck.getCurrentTime();
  if (!dur || dur < 12) return;

  const outroPoint = getOutgoingOutroPoint(activeDeck);
  const remainToOutro = outroPoint - cur;
  const nextDeck = activeDeck === deckA ? deckB : deckA;

  const plan =
    nextDeck.mode !== 'empty'
      ? getMixPlan(activeDeck, nextDeck)
      : { durationSec: FALLBACK_SECS[fadeDurIdx] || 10, fromBpm: activeDeck.getEffectiveBpm() };
  const barSec = plan.fromBpm ? 240 / plan.fromBpm : 0;
  const rate = Math.max(0.5, activeDeck.pitchRate * (activeDeck.rpm === 45 ? 1.25 : 1));
  const leadTrackSec = (plan.durationSec + barSec + 0.4) * rate;

  // 1. Preload next harmonically compatible track from LP Crate ahead of outro
  const nextFinished =
    nextDeck.mode !== 'empty' &&
    nextDeck.getDuration() > 0 &&
    nextDeck.getCurrentTime() >= nextDeck.getDuration() - 4;

  const hasPoolForNext =
    (deckPlaylists[nextDeck.id] && deckPlaylists[nextDeck.id].items.length > 0) || crateItems.length > 0;

  if (
    remainToOutro <= leadTrackSec + 22 &&
    (nextDeck.mode === 'empty' || nextFinished) &&
    !nextDeck.isLoading &&
    !isAutoPreloading &&
    hasPoolForNext
  ) {
    const fromOwnPl = deckPlaylists[nextDeck.id] && deckPlaylists[nextDeck.id].items.length > 0;
    const nextItem = pickNextTrackForDeck(nextDeck.id, activeDeck.trackTitle, activeDeck);
    if (nextItem) {
      isAutoPreloading = true;
      const compat = scoreCrateCompatibility(nextItem, activeDeck);
      const hint = fromOwnPl
        ? ` (Deck ${nextDeck.id} 플리)`
        : compat.recommended && nextItem.camelot
          ? ` (${nextItem.camelot} · ${nextItem.bpm} BPM 하모닉 추천)`
          : '';
      loadCrateItemToDeck(nextItem, nextDeck, { silent: true })
        .then(() => {
          showToast(`AUTO DJ 다음 곡 선곡 (Deck ${nextDeck.id})${hint}: ${nextItem.title}`);
        })
        .finally(() => {
          isAutoPreloading = false;
        });
      return;
    }
  }

  // 2. Trigger phrase-aligned transition right before outro finishes
  if (cur > 4 && remainToOutro <= leadTrackSec && nextDeck.mode !== 'empty' && !nextDeck.isLoading) {
    if (nextDeck.getDuration() > 0 && nextDeck.getCurrentTime() > nextDeck.getDuration() * 0.7) {
      nextDeck.seekTo(getIncomingCuePoint(nextDeck));
    }
    startSmartTransition(nextDeck.id, { isAutoDj: true });
  }
}

btnAutoToA.addEventListener('click', () => startSmartTransition('A'));
btnAutoToB.addEventListener('click', () => startSmartTransition('B'));

btnFadeDur.addEventListener('click', () => {
  fadeDurIdx = (fadeDurIdx + 1) % PHRASE_BARS.length;
  const bars = PHRASE_BARS[fadeDurIdx];
  btnFadeDur.textContent = `${bars}마디`;
  saveSessionPatch({ fadeDurIdx });
  showToast(`오토믹스 프레이징 길이: ${bars}마디 (${bars * 4}박 기준 믹스)`);
});

btnAutoDj.addEventListener('click', async () => {
  audioEngine.ensureContext();
  autoDjEnabled = !autoDjEnabled;
  btnAutoDj.classList.toggle('active', autoDjEnabled);

  if (autoDjEnabled) {
    if (!deckA.isPlaying && !deckB.isPlaying) {
      if (deckA.mode !== 'empty') {
        startSmartTransition('A', { isAutoDj: true });
      } else if (deckB.mode !== 'empty') {
        startSmartTransition('B', { isAutoDj: true });
      } else if (deckPlaylists.A.items.length > 0 || crateItems.length > 0) {
        const first = pickNextTrackForDeck('A', '', null);
        if (first) {
          await loadCrateItemToDeck(first, deckA, { silent: true });
          startSmartTransition('A', { isAutoDj: true });
        }
      }
    }
    showToast(
      `AUTO DJ 켜짐 — ${MIX_STYLES[mixStyleIdx].label} · ${PHRASE_BARS[fadeDurIdx]}마디 프레이징 · 카멜롯 하모닉 선곡 활성화`
    );
  } else {
    showToast('AUTO DJ 자동 연속 전환이 꺼졌습니다.');
  }
});

// Background-tab-safe timer so transitions & Auto-DJ never pause when Chrome is minimized
setInterval(() => {
  stepSmartTransition(performance.now());
  tickAutoDjScheduler();
}, 250);

const btnLamp = document.getElementById('btn-toggle-lamp');
btnLamp.addEventListener('click', () => {
  document.body.classList.toggle('lamp-on');
  const on = document.body.classList.contains('lamp-on');
  btnLamp.classList.toggle('active', on);
  saveSessionPatch({ lampOn: on });
});

const btnCrackle = document.getElementById('btn-toggle-crackle');
btnCrackle.addEventListener('click', () => {
  const next = !audioEngine.crackleEnabled;
  audioEngine.setCrackleEnabled(next);
  btnCrackle.classList.toggle('active', next);
  btnCrackle.textContent = next ? 'ON' : 'OFF';
  btnCrackle.setAttribute('aria-pressed', String(next));
  saveSessionPatch({ crackleEnabled: next });
  showToast(next ? 'LP 아날로그 바늘 질감음 켜짐' : 'LP 바늘 질감음 꺼짐');
});

// ==================== DISK CACHE MANAGEMENT STRIP ====================
const cacheBar = document.getElementById('cache-bar');
const btnOpenCache = document.getElementById('btn-open-cache');
const cacheStatText = document.getElementById('cache-stat-text');

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function refreshCacheStats() {
  if (!cacheStatText) return;
  try {
    const res = await fetch('/api/cache-stats');
    const st = await res.json();
    cacheStatText.textContent = `유튜브 오디오 ${formatMb(st.ytBytes)} (${st.ytFiles}개) · AI 스템 ${formatMb(st.stemsBytes)} (${st.stemsFiles}개) · 합계 ${formatMb(st.totalBytes)}`;
  } catch {
    cacheStatText.textContent = '캐시 정보를 불러올 수 없습니다.';
  }
}

function toggleCacheBar(forceOpen) {
  if (!cacheBar || !btnOpenCache) return;
  const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : cacheBar.hidden;
  cacheBar.hidden = !shouldOpen;
  btnOpenCache.classList.toggle('active', shouldOpen);
  btnOpenCache.setAttribute('aria-expanded', String(shouldOpen));
  if (shouldOpen) refreshCacheStats();
}

if (btnOpenCache) btnOpenCache.addEventListener('click', () => toggleCacheBar());
const btnCloseCache = document.getElementById('close-cache');
if (btnCloseCache) btnCloseCache.addEventListener('click', () => toggleCacheBar(false));

async function triggerCacheClean(target, label) {
  try {
    const res = await fetch('/api/cache-clean', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target })
    });
    const data = await res.json();
    await refreshCacheStats();
    showToast(`${label} 완료 (${formatMb(data.freedBytes || 0)} 확보됨)`);
  } catch {
    showToast('캐시 정리에 실패했습니다.');
  }
}

const btnCleanYtCache = document.getElementById('btn-clean-yt-cache');
const btnCleanStemCache = document.getElementById('btn-clean-stem-cache');
if (btnCleanYtCache) btnCleanYtCache.addEventListener('click', () => triggerCacheClean('yt', '유튜브 캐시 정리'));
if (btnCleanStemCache) btnCleanStemCache.addEventListener('click', () => triggerCacheClean('stems', 'AI 스템 캐시 정리'));

const shortcutsBar = document.getElementById('shortcuts-bar');
const btnShortcuts = document.getElementById('btn-shortcuts');
function toggleShortcuts(forceOpen) {
  const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : shortcutsBar.hidden;
  shortcutsBar.hidden = !shouldOpen;
  btnShortcuts.classList.toggle('active', shouldOpen);
  btnShortcuts.setAttribute('aria-expanded', String(shouldOpen));
}
btnShortcuts.addEventListener('click', () => toggleShortcuts());
document.getElementById('close-shortcuts').addEventListener('click', () => toggleShortcuts(false));

// ==================== PER-DECK INDEPENDENT PLAYLISTS (DECK A / DECK B) ====================
const DECK_PL_KEY = 'at_night_deck_playlists_v1';
function loadDeckPlaylistsFromStorage() {
  const fallback = {
    A: { items: [], index: -1, autoNext: true },
    B: { items: [], index: -1, autoNext: true }
  };
  try {
    const parsed = JSON.parse(localStorage.getItem(DECK_PL_KEY) || '{}');
    for (const id of ['A', 'B']) {
      if (parsed && parsed[id] && Array.isArray(parsed[id].items)) {
        fallback[id] = {
          items: parsed[id].items,
          index: typeof parsed[id].index === 'number' ? parsed[id].index : -1,
          autoNext: parsed[id].autoNext !== false
        };
      }
    }
  } catch {}
  return fallback;
}
const deckPlaylists = loadDeckPlaylistsFromStorage();

function saveDeckPlaylists() {
  try {
    localStorage.setItem(DECK_PL_KEY, JSON.stringify(deckPlaylists));
  } catch {}
}

function enrichFromCrate(track) {
  if (!track) return track;
  const hit = crateItems.find(
    (c) =>
      (track.id && c.id === track.id) ||
      (track.videoId && c.videoId === track.videoId) ||
      (track.url && c.url === track.url)
  );
  return hit ? { ...track, ...hit } : track;
}

async function addTrackToDeckPlaylist(deckId, track, { alsoSaveCrate = true, silent = false } = {}) {
  const pl = deckPlaylists[deckId];
  if (!pl || !track || !track.title) return false;
  let savedTrack = { ...track };
  if (alsoSaveCrate && track.type === 'youtube' && track.videoId) {
    const created = await handleCrateAdd({
      type: 'youtube',
      title: track.title,
      artist: track.artist || 'YouTube',
      videoId: track.videoId,
      url: track.url || `https://www.youtube.com/watch?v=${track.videoId}`,
      thumbnail: track.thumbnail || `https://i.ytimg.com/vi/${track.videoId}/hqdefault.jpg`
    });
    if (created) savedTrack = { ...savedTrack, ...created };
  }

  const dup = pl.items.some(
    (it) =>
      (savedTrack.videoId && it.videoId === savedTrack.videoId) ||
      (savedTrack.url && it.url === savedTrack.url)
  );
  if (dup) {
    if (!silent) showToast(`Deck ${deckId} 플레이리스트에 이미 있는 곡입니다.`);
    return false;
  }

  pl.items.push({
    id: savedTrack.id || `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type: savedTrack.type || 'youtube',
    title: savedTrack.title,
    artist: savedTrack.artist || '',
    videoId: savedTrack.videoId || null,
    url: savedTrack.url || (savedTrack.videoId ? `https://www.youtube.com/watch?v=${savedTrack.videoId}` : null),
    thumbnail: savedTrack.thumbnail || null,
    bpm: savedTrack.bpm || null,
    camelot: savedTrack.camelot || null
  });
  saveDeckPlaylists();
  renderDeckPlaylist(deckId);
  if (!silent) showToast(`Deck ${deckId} 플레이리스트에 추가됨: ${savedTrack.title}`);
  return true;
}

function setDeckPlaylistOpen(deckId, forceOpen) {
  const panel = document.getElementById(`deck-pl-panel-${deckId}`);
  const btn = document.getElementById(`deck-pl-btn-${deckId}`);
  if (!panel || !btn) return;
  const open = typeof forceOpen === 'boolean' ? forceOpen : panel.hidden;
  panel.hidden = !open;
  btn.classList.toggle('active', open);
  btn.setAttribute('aria-expanded', String(open));
  if (open) renderDeckPlaylist(deckId);
}

async function loadDeckPlaylistTrackAt(deckId, idx, { autoplay = false } = {}) {
  const pl = deckPlaylists[deckId];
  const deck = deckId === 'A' ? deckA : deckB;
  if (!pl || !pl.items.length || idx < 0 || idx >= pl.items.length) return;
  pl.index = idx;
  saveDeckPlaylists();
  const item = enrichFromCrate(pl.items[idx]);
  renderDeckPlaylist(deckId);
  await loadCrateItemToDeck(item, deck, { silent: true });
  showToast(`Deck ${deckId} 플리 [${idx + 1}/${pl.items.length}]: ${item.title}`);
  if (autoplay) {
    setTimeout(() => {
      if (deck.mode !== 'empty' && !deck.isPlaying) deck.play();
    }, 120);
  }
}

function pickNextTrackForDeck(deckId, excludeTitle = '', refDeck = null) {
  const pl = deckPlaylists[deckId];
  if (pl && pl.items.length > 0) {
    let nextIdx = (pl.index + 1) % pl.items.length;
    if (pl.items.length > 1 && pl.items[nextIdx].title === excludeTitle) {
      nextIdx = (nextIdx + 1) % pl.items.length;
    }
    pl.index = nextIdx;
    saveDeckPlaylists();
    renderDeckPlaylist(deckId);
    return enrichFromCrate(pl.items[nextIdx]);
  }
  return pickNextCrateItem(excludeTitle, refDeck);
}

async function handleDeckTrackEnded(deck) {
  if (activeTransition) return;
  const pl = deckPlaylists[deck.id];
  if (!pl || !pl.autoNext || pl.items.length === 0) return;
  const nextIdx = (pl.index + 1) % pl.items.length;
  if (pl.items.length === 1 && deck.trackTitle === pl.items[0].title) return;
  await loadDeckPlaylistTrackAt(deck.id, nextIdx, { autoplay: true });
}

async function importPlaylistUrlToDeck(deckId, url, { autoLoadFirst = false } = {}) {
  showToast(`Deck ${deckId} 유튜브 재생목록 가져오는 중...`);
  try {
    const res = await fetch(`/api/yt-playlist?url=${encodeURIComponent(url)}`);
    const data = await res.json();
    const entries = Array.isArray(data && data.items) ? data.items : [];
    if (!entries.length) {
      showToast(data.error || '재생목록에서 곡을 찾지 못했습니다.');
      return;
    }
    const startLen = deckPlaylists[deckId].items.length;
    let added = 0;
    for (const item of entries) {
      const ok = await addTrackToDeckPlaylist(deckId, { type: 'youtube', ...item }, { alsoSaveCrate: true, silent: true });
      if (ok) added++;
    }
    setDeckPlaylistOpen(deckId, true);
    showToast(`Deck ${deckId} 플레이리스트에 ${added}곡을 올렸습니다!`);
    if (autoLoadFirst && added > 0) {
      await loadDeckPlaylistTrackAt(deckId, startLen, { autoplay: false });
    }
  } catch {
    showToast('재생목록 가져오기에 실패했습니다.');
  }
}

let draggedDeckPl = null;
function renderDeckPlaylist(deckId) {
  const pl = deckPlaylists[deckId];
  const deck = deckId === 'A' ? deckA : deckB;
  const listEl = document.getElementById(`deck-pl-list-${deckId}`);
  const cntEl = document.getElementById(`deck-pl-cnt-${deckId}`);
  const btnEl = document.getElementById(`deck-pl-btn-${deckId}`);
  const autoBtn = document.getElementById(`deck-pl-auto-${deckId}`);
  if (!pl || !listEl) return;

  if (cntEl) cntEl.textContent = String(pl.items.length);
  if (btnEl) btnEl.classList.toggle('has-items', pl.items.length > 0);
  if (autoBtn) {
    autoBtn.classList.toggle('active', pl.autoNext);
    autoBtn.setAttribute('aria-pressed', String(pl.autoNext));
  }

  if (!pl.items.length) {
    listEl.innerHTML = `<div class="deck-pl-empty">Deck ${deckId} 플레이리스트가 비어 있습니다. 위에서 가수·제목을 검색하거나 유튜브 재생목록 링크를 넣거나, LP 보관함에서 <strong>+${deckId}플리</strong>를 눌러 담아보세요.</div>`;
    return;
  }

  listEl.innerHTML = '';
  pl.items.forEach((rawItem, idx) => {
    const item = enrichFromCrate(rawItem);
    const isCurrent =
      (deck.currentVideoId && item.videoId && deck.currentVideoId === item.videoId) ||
      (deck.trackTitle && deck.trackTitle === item.title);

    const row = document.createElement('div');
    row.className = `deck-pl-row${isCurrent ? ' playing-now' : ''}`;
    row.draggable = true;

    row.addEventListener('dragstart', () => {
      draggedDeckPl = { deckId, idx };
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => {
      draggedDeckPl = null;
      row.classList.remove('dragging');
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      row.classList.add('drag-target');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drag-target'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drag-target');
      if (!draggedDeckPl || draggedDeckPl.deckId !== deckId || draggedDeckPl.idx === idx) return;
      const [moved] = pl.items.splice(draggedDeckPl.idx, 1);
      pl.items.splice(idx, 0, moved);
      saveDeckPlaylists();
      renderDeckPlaylist(deckId);
    });

    const num = document.createElement('span');
    num.className = 'deck-pl-num';
    num.textContent = String(idx + 1);

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'deck-pl-item-main';
    const metaParts = [item.artist || (item.type === 'youtube' ? 'YouTube' : 'MP3')];
    if (item.bpm) metaParts.push(`${item.bpm} BPM`);
    if (item.camelot) metaParts.push(item.camelot);
    playBtn.innerHTML = `<span class="deck-pl-item-title"></span><span class="deck-pl-item-sub"></span>`;
    playBtn.querySelector('.deck-pl-item-title').textContent = item.title;
    playBtn.querySelector('.deck-pl-item-sub').textContent = metaParts.join(' · ');
    playBtn.addEventListener('click', () => loadDeckPlaylistTrackAt(deckId, idx, { autoplay: false }));

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'crate-del-btn';
    rmBtn.setAttribute('aria-label', '플레이리스트에서 삭제');
    rmBtn.innerHTML = `<svg class="ui-icon tiny" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
    rmBtn.addEventListener('click', () => {
      pl.items.splice(idx, 1);
      if (pl.index >= pl.items.length) pl.index = pl.items.length - 1;
      saveDeckPlaylists();
      renderDeckPlaylist(deckId);
    });

    row.append(num, playBtn, rmBtn);
    listEl.appendChild(row);
  });
}

function initDeckPlaylistControls(deckId) {
  const btn = document.getElementById(`deck-pl-btn-${deckId}`);
  const closeBtn = document.getElementById(`deck-pl-close-${deckId}`);
  const autoBtn = document.getElementById(`deck-pl-auto-${deckId}`);
  const nextBtn = document.getElementById(`deck-pl-next-${deckId}`);
  const clearBtn = document.getElementById(`deck-pl-clear-${deckId}`);
  const form = document.getElementById(`deck-pl-form-${deckId}`);
  const input = document.getElementById(`deck-pl-input-${deckId}`);
  const searchBox = document.getElementById(`deck-pl-search-${deckId}`);

  if (btn) btn.addEventListener('click', () => setDeckPlaylistOpen(deckId));
  if (closeBtn) closeBtn.addEventListener('click', () => setDeckPlaylistOpen(deckId, false));
  if (autoBtn) {
    autoBtn.addEventListener('click', () => {
      deckPlaylists[deckId].autoNext = !deckPlaylists[deckId].autoNext;
      saveDeckPlaylists();
      renderDeckPlaylist(deckId);
      showToast(`Deck ${deckId} 플레이리스트 연속재생 ${deckPlaylists[deckId].autoNext ? '켜짐' : '꺼짐'}`);
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      const pl = deckPlaylists[deckId];
      if (!pl.items.length) {
        showToast(`Deck ${deckId} 플레이리스트에 곡을 먼저 추가해 주세요.`);
        return;
      }
      const nextIdx = (pl.index + 1) % pl.items.length;
      loadDeckPlaylistTrackAt(deckId, nextIdx, { autoplay: (deckId === 'A' ? deckA : deckB).isPlaying });
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      deckPlaylists[deckId].items = [];
      deckPlaylists[deckId].index = -1;
      saveDeckPlaylists();
      renderDeckPlaylist(deckId);
      showToast(`Deck ${deckId} 플레이리스트를 비웠습니다.`);
    });
  }
  if (form && input && searchBox) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = input.value.trim();
      if (!raw) return;

      if (/[?&]list=/.test(raw) && /^https?:\/\//i.test(raw)) {
        input.value = '';
        searchBox.hidden = true;
        await importPlaylistUrlToDeck(deckId, raw, { autoLoadFirst: deckPlaylists[deckId].items.length === 0 });
        return;
      }

      const vid = parseYouTubeId(raw);
      if (vid) {
        input.value = '';
        searchBox.hidden = true;
        const meta = await fetchYouTubeMeta(vid);
        await addTrackToDeckPlaylist(deckId, {
          type: 'youtube',
          title: meta.title,
          artist: meta.artist,
          videoId: vid,
          url: `https://www.youtube.com/watch?v=${vid}`,
          thumbnail: meta.thumbnail
        });
        return;
      }

      // Artist / title search directly inside Deck Playlist panel!
      searchBox.hidden = false;
      searchBox.innerHTML = `<div class="yt-search-empty">"${raw.replace(/[<>&"]/g, '')}" 유튜브 링크 검색 중...</div>`;
      try {
        const res = await fetch(`/api/yt-search?q=${encodeURIComponent(raw)}`);
        const data = await res.json();
        const results = Array.isArray(data && data.items) ? data.items : [];
        if (!results.length) {
          searchBox.innerHTML = `<div class="yt-search-empty">검색 결과가 없습니다.</div>`;
          return;
        }
        searchBox.innerHTML = '';
        results.slice(0, 5).forEach((item) => {
          const row = document.createElement('div');
          row.className = 'deck-pl-search-row';
          const durStr = item.duration
            ? `${Math.floor(item.duration / 60)}:${String(item.duration % 60).padStart(2, '0')}`
            : '';
          row.innerHTML = `<span class="deck-pl-search-title"></span><button type="button" class="mini-pad primary">+${deckId}플리</button>`;
          row.querySelector('.deck-pl-search-title').textContent = `${item.title}${durStr ? ` (${durStr})` : ''}`;
          const addBtn = row.querySelector('button');
          addBtn.addEventListener('click', async () => {
            await addTrackToDeckPlaylist(deckId, {
              type: 'youtube',
              title: item.title,
              artist: item.artist,
              videoId: item.videoId,
              url: item.url || `https://www.youtube.com/watch?v=${item.videoId}`,
              thumbnail: item.thumbnail
            });
            addBtn.textContent = '추가됨 ✓';
            addBtn.disabled = true;
          });
          searchBox.appendChild(row);
        });
      } catch {
        searchBox.innerHTML = `<div class="yt-search-empty">검색 중 오류가 발생했습니다.</div>`;
      }
    });
  }
  renderDeckPlaylist(deckId);
}

initDeckPlaylistControls('A');
initDeckPlaylistControls('B');

// ==================== LP CRATE ARTIST/TITLE YOUTUBE SEARCH PICKER ====================
const crateSearchPanel = document.getElementById('crate-yt-search-panel');
const crateSearchStatus = document.getElementById('crate-yt-search-status');
const crateSearchList = document.getElementById('crate-yt-search-list');
const btnCloseCrateSearch = document.getElementById('crate-yt-search-close');

if (btnCloseCrateSearch && crateSearchPanel) {
  btnCloseCrateSearch.addEventListener('click', () => {
    crateSearchPanel.hidden = true;
    if (crateSearchList) crateSearchList.innerHTML = '';
  });
}

document.getElementById('crate-yt-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('crate-yt-input');
  const raw = input.value.trim();
  if (!raw) return;

  // 1. YouTube Playlist bulk import (?list=...)
  if (/[?&]list=/.test(raw) && /^https?:\/\//i.test(raw)) {
    input.value = '';
    if (crateSearchPanel) crateSearchPanel.hidden = true;
    showToast('유튜브 재생목록 트랙을 가져오는 중...');
    try {
      const res = await fetch(`/api/yt-playlist?url=${encodeURIComponent(raw)}`);
      const data = await res.json();
      const entries = Array.isArray(data && data.items) ? data.items : [];
      if (!entries.length) {
        showToast(data.error || '재생목록에서 곡을 찾지 못했습니다.');
        return;
      }
      for (const item of entries) {
        await handleCrateAdd({ type: 'youtube', ...item });
      }
      showToast(`유튜브 재생목록 ${entries.length}곡을 LP 보관함에 담았습니다!`);
    } catch {
      showToast('재생목록 가져오기에 실패했습니다.');
    }
    return;
  }

  // 2. Single YouTube video URL/ID
  const vid = parseYouTubeId(raw);
  if (vid) {
    input.value = '';
    if (crateSearchPanel) crateSearchPanel.hidden = true;
    const meta = await fetchYouTubeMeta(vid);
    await handleCrateAdd({
      type: 'youtube',
      title: meta.title,
      artist: meta.artist,
      videoId: vid,
      url: `https://www.youtube.com/watch?v=${vid}`,
      thumbnail: meta.thumbnail
    });
    showToast(`LP 보관함에 추가됨: ${meta.title}`);
    return;
  }

  // 3. Artist / Song Title Search -> find YouTube links -> interactive save picker!
  if (!crateSearchPanel || !crateSearchList || !crateSearchStatus) return;
  crateSearchPanel.hidden = false;
  crateSearchStatus.textContent = `"${raw}" 유튜브 링크 검색 중...`;
  crateSearchList.innerHTML = `<div class="yt-search-empty">유튜브에서 "${raw.replace(/[<>&"]/g, '')}" 링크를 찾고 있습니다...</div>`;

  try {
    const res = await fetch(`/api/yt-search?q=${encodeURIComponent(raw)}`);
    const data = await res.json();
    const results = Array.isArray(data && data.items) ? data.items : [];
    if (!results.length) {
      crateSearchStatus.textContent = `"${raw}" 검색 결과 없음`;
      crateSearchList.innerHTML = `<div class="yt-search-empty">일치하는 유튜브 트랙을 찾지 못했습니다.</div>`;
      return;
    }

    crateSearchStatus.textContent = `"${raw}" 검색 결과 ${results.length}건 — 링크 확인 후 보관함 또는 A/B 플리에 담으세요`;
    crateSearchList.innerHTML = '';

    results.forEach((item) => {
      const watchUrl = item.url || `https://www.youtube.com/watch?v=${item.videoId}`;
      const alreadyInCrate = crateItems.some((c) => c.videoId === item.videoId);
      const durStr = item.duration
        ? `${Math.floor(item.duration / 60)}:${String(item.duration % 60).padStart(2, '0')}`
        : '';

      const card = document.createElement('div');
      card.className = 'crate-yt-search-item';

      const thumb = document.createElement('div');
      thumb.className = 'yt-search-thumb';
      thumb.style.backgroundImage = `url("${item.thumbnail}")`;

      const meta = document.createElement('div');
      meta.className = 'crate-yt-search-meta';
      const titleEl = document.createElement('div');
      titleEl.className = 'yt-search-title';
      titleEl.textContent = item.title;
      const subEl = document.createElement('div');
      subEl.className = 'crate-yt-search-sub';
      const linkEl = document.createElement('a');
      linkEl.href = watchUrl;
      linkEl.target = '_blank';
      linkEl.rel = 'noopener noreferrer';
      linkEl.className = 'crate-yt-link';
      linkEl.textContent = `youtu.be/${item.videoId}`;
      subEl.append(document.createTextNode([item.artist, durStr].filter(Boolean).join(' · ') + ' · '), linkEl);
      meta.append(titleEl, subEl);

      const acts = document.createElement('div');
      acts.className = 'crate-yt-search-actions';

      const btnSave = document.createElement('button');
      btnSave.type = 'button';
      btnSave.className = `mini-pad${alreadyInCrate ? '' : ' primary'}`;
      btnSave.textContent = alreadyInCrate ? '담김 ✓' : '보관함 담기';
      btnSave.disabled = alreadyInCrate;
      btnSave.addEventListener('click', async () => {
        await handleCrateAdd({
          type: 'youtube',
          title: item.title,
          artist: item.artist,
          videoId: item.videoId,
          url: watchUrl,
          thumbnail: item.thumbnail
        });
        btnSave.textContent = '담김 ✓';
        btnSave.disabled = true;
        showToast(`LP 보관함에 저장됨: ${item.title}`);
      });

      const btnAddA = document.createElement('button');
      btnAddA.type = 'button';
      btnAddA.className = 'mini-pad';
      btnAddA.textContent = '+A플리';
      btnAddA.addEventListener('click', async () => {
        await addTrackToDeckPlaylist('A', {
          type: 'youtube',
          title: item.title,
          artist: item.artist,
          videoId: item.videoId,
          url: watchUrl,
          thumbnail: item.thumbnail
        });
        btnAddA.textContent = 'A ✓';
        btnAddA.disabled = true;
        btnSave.textContent = '담김 ✓';
        btnSave.disabled = true;
      });

      const btnAddB = document.createElement('button');
      btnAddB.type = 'button';
      btnAddB.className = 'mini-pad';
      btnAddB.textContent = '+B플리';
      btnAddB.addEventListener('click', async () => {
        await addTrackToDeckPlaylist('B', {
          type: 'youtube',
          title: item.title,
          artist: item.artist,
          videoId: item.videoId,
          url: watchUrl,
          thumbnail: item.thumbnail
        });
        btnAddB.textContent = 'B ✓';
        btnAddB.disabled = true;
        btnSave.textContent = '담김 ✓';
        btnSave.disabled = true;
      });

      acts.append(btnSave, btnAddA, btnAddB);
      card.append(thumb, meta, acts);
      crateSearchList.appendChild(card);
    });
  } catch {
    crateSearchStatus.textContent = '검색 실패';
    crateSearchList.innerHTML = `<div class="yt-search-empty">유튜브 검색 중 오류가 발생했습니다.</div>`;
  }
});

document.getElementById('crate-mp3-input').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []);
  for (const file of files) {
    await handleCrateAdd({
      type: 'mp3-upload',
      file,
      title: file.name.replace(/\.[^.]+$/, '')
    });
  }
  if (files.length) showToast(`${files.length}개의 오디오 파일을 보관함에 저장했습니다.`);
  e.target.value = '';
});

window.addEventListener('keydown', (e) => {
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

  const key = e.key.toLowerCase();
  if (key === 'q') {
    e.preventDefault();
    deckA.togglePlay();
  } else if (key === 'p') {
    e.preventDefault();
    deckB.togglePlay();
  } else if (key === 'w') {
    e.preventDefault();
    deckA.triggerMainCue();
  } else if (key === 'o') {
    e.preventDefault();
    deckB.triggerMainCue();
  } else if (key === 's') {
    e.preventDefault();
    deckA.syncToOtherDeck();
  } else if (key === 'l') {
    e.preventDefault();
    deckB.syncToOtherDeck();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    cancelAutoFade();
    applyCrossfader(parseFloat(crossfaderEl.value) - 0.12);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    cancelAutoFade();
    applyCrossfader(parseFloat(crossfaderEl.value) + 0.12);
  } else if (e.code === 'Space') {
    e.preventDefault();
    cancelAutoFade();
    applyCrossfader(0);
  } else if (['1', '2', '3'].includes(key)) {
    deckA.triggerHotCue(parseInt(key, 10) - 1);
  } else if (['8', '9', '0'].includes(key)) {
    const map = { '8': 0, '9': 1, '0': 2 };
    deckB.triggerHotCue(map[key]);
  } else if (e.key === 'Escape') {
    setDeckPlaylistOpen('A', false);
    setDeckPlaylistOpen('B', false);
    if (crateSection.classList.contains('open')) setCrateDrawerOpen(false);
    else if (!deviceRoutingBar.hidden) toggleDeviceBar(false);
    else if (cacheBar && !cacheBar.hidden) toggleCacheBar(false);
    else if (!shortcutsBar.hidden) toggleShortcuts(false);
  }
});

// ==================== PARALLEL DUAL BEAT-SYNC RGB BRIDGE & TWO-TRACK BPM MATCH HUB ====================
const syncCanvas = document.getElementById('sync-bridge-canvas');
const syncCtx = syncCanvas.getContext('2d');
const bridgeTagA = document.getElementById('bridge-tag-A');
const bridgeTagB = document.getElementById('bridge-tag-B');
const bpmMatchStatusEl = document.getElementById('bpm-match-status');
const btnBpmAnalyze = document.getElementById('btn-bpm-analyze');
const btnBpmToA = document.getElementById('btn-bpm-to-a');
const btnBpmToAvg = document.getElementById('btn-bpm-to-avg');
const btnBpmToB = document.getElementById('btn-bpm-to-b');
const btnBpmLock = document.getElementById('btn-bpm-lock');

let lastBpmStatusKey = '';
function updateBpmMatchStatusUI() {
  if (!bpmMatchStatusEl || !deckA || !deckB) return;
  const analyzing = deckA.isAnalyzingBpm || deckB.isAnalyzingBpm;
  const bpmA = deckA.getEffectiveBpm();
  const bpmB = deckB.getEffectiveBpm();

  let text = 'BPM 대기';
  let cls = '';

  if (analyzing) {
    text = 'BPM 분석중...';
    cls = 'analyzing';
  } else if (bpmA && bpmB) {
    const directDiff = Math.abs(bpmA - bpmB);
    const halfDiff = Math.min(Math.abs(bpmA - bpmB * 2), Math.abs(bpmA * 2 - bpmB));
    const isMatched = directDiff < 0.16 || halfDiff < 0.24;
    if (isMatched) {
      text = `일치 · ${bpmA.toFixed(1)}`;
      cls = 'matched';
    } else {
      text = `Δ ${directDiff.toFixed(1)} BPM`;
      cls = 'diff';
    }
  } else if (bpmA) {
    text = `A ${bpmA.toFixed(1)}`;
  } else if (bpmB) {
    text = `B ${bpmB.toFixed(1)}`;
  }

  const key = `${text}|${cls}`;
  if (key !== lastBpmStatusKey) {
    lastBpmStatusKey = key;
    bpmMatchStatusEl.textContent = text;
    bpmMatchStatusEl.className = `bpm-match-status${cls ? ` ${cls}` : ''}`;
  }
}

async function ensureBothTracksBpmAnalyzed() {
  if (deckA.mode === 'empty' || deckB.mode === 'empty') {
    showToast('Deck A와 Deck B에 모두 곡을 올린 뒤 BPM 통일을 사용할 수 있습니다.');
    return false;
  }
  const tasks = [];
  if (!deckA.baseBpm) tasks.push(deckA.analyzeBpm({ silent: true }));
  if (!deckB.baseBpm) tasks.push(deckB.analyzeBpm({ silent: true }));
  if (tasks.length) {
    updateBpmMatchStatusUI();
    await Promise.all(tasks);
    updateBpmMatchStatusUI();
  }
  if (!deckA.baseBpm || !deckB.baseBpm) {
    showToast('한쪽 트랙의 BPM을 감지할 수 없습니다. (유튜브/MP3 오디오 로드 완료 후 시도해 주세요)');
    return false;
  }
  return true;
}

async function unifyBothDecksBpm(mode) {
  const ready = await ensureBothTracksBpmAnalyzed();
  if (!ready) return;

  const bpmA = deckA.getEffectiveBpm();
  const bpmB = deckB.getEffectiveBpm();

  if (mode === 'A') {
    deckB.matchToTargetBpm(bpmA, { phaseRefDeck: deckA });
    updateBpmMatchStatusUI();
    const keyHint = Math.abs(deckB.pitchRate - 1) > 0.06 && !deckB.keyLock ? ' (음정 유지: KEY)' : '';
    showToast(
      `두 트랙 BPM 통일 → Deck A 기준 ${bpmA.toFixed(1)} BPM (Deck B ${deckB.pitchRate.toFixed(2)}x)${keyHint}`
    );
  } else if (mode === 'B') {
    deckA.matchToTargetBpm(bpmB, { phaseRefDeck: deckB });
    updateBpmMatchStatusUI();
    const keyHint = Math.abs(deckA.pitchRate - 1) > 0.06 && !deckA.keyLock ? ' (음정 유지: KEY)' : '';
    showToast(
      `두 트랙 BPM 통일 → Deck B 기준 ${bpmB.toFixed(1)} BPM (Deck A ${deckA.pitchRate.toFixed(2)}x)${keyHint}`
    );
  } else {
    // Octave-aware midpoint average BPM so neither track speeds up/slows down excessively
    let normB = bpmB;
    if (bpmB / bpmA > 1.6) normB = bpmB / 2;
    else if (bpmB / bpmA < 0.625) normB = bpmB * 2;
    const targetMid = Math.round(((bpmA + normB) / 2) * 10) / 10;

    deckA.matchToTargetBpm(targetMid);
    deckB.matchToTargetBpm(targetMid, { phaseRefDeck: deckA });
    updateBpmMatchStatusUI();

    const bigShift =
      (Math.abs(deckA.pitchRate - 1) > 0.06 && !deckA.keyLock) ||
      (Math.abs(deckB.pitchRate - 1) > 0.06 && !deckB.keyLock);
    const keyHint = bigShift ? ' (음정 유지: KEY)' : '';
    showToast(
      `두 트랙 평균 BPM 통일 → ${targetMid.toFixed(1)} BPM (A ${deckA.pitchRate.toFixed(2)}x · B ${deckB.pitchRate.toFixed(2)}x)${keyHint}`
    );
  }
}

if (btnBpmAnalyze) {
  btnBpmAnalyze.addEventListener('click', async () => {
    const loaded = [deckA, deckB].filter((d) => d.mode !== 'empty');
    if (!loaded.length) {
      showToast('Deck A 또는 Deck B에 유튜브 노래나 MP3 파일을 먼저 올려주세요.');
      return;
    }
    btnBpmAnalyze.disabled = true;
    btnBpmAnalyze.classList.add('analyzing');
    btnBpmAnalyze.textContent = '분석중...';
    updateBpmMatchStatusUI();
    try {
      await Promise.all(loaded.map((d) => d.analyzeBpm({ force: true, silent: true })));
      updateBpmMatchStatusUI();
      loadCrateFromServer();
      const aStr = deckA.getEffectiveBpm() ? `${deckA.getEffectiveBpm().toFixed(1)} BPM` : '--';
      const bStr = deckB.getEffectiveBpm() ? `${deckB.getEffectiveBpm().toFixed(1)} BPM` : '--';
      showToast(`BPM 정밀 분석 완료 — Deck A: ${aStr} · Deck B: ${bStr}`);
    } finally {
      btnBpmAnalyze.disabled = false;
      btnBpmAnalyze.classList.remove('analyzing');
      btnBpmAnalyze.textContent = 'BPM 분석';
    }
  });
}

if (btnBpmToA) btnBpmToA.addEventListener('click', () => unifyBothDecksBpm('A'));
if (btnBpmToAvg) btnBpmToAvg.addEventListener('click', () => unifyBothDecksBpm('avg'));
if (btnBpmToB) btnBpmToB.addEventListener('click', () => unifyBothDecksBpm('B'));

if (btnBpmLock) {
  btnBpmLock.addEventListener('click', async () => {
    bpmLinkLocked = !bpmLinkLocked;
    btnBpmLock.classList.toggle('active', bpmLinkLocked);
    btnBpmLock.setAttribute('aria-pressed', String(bpmLinkLocked));
    if (bpmLinkLocked) {
      if (deckA.mode !== 'empty' && deckB.mode !== 'empty') {
        const mode = deckA.isPlaying && !deckB.isPlaying ? 'A' : deckB.isPlaying && !deckA.isPlaying ? 'B' : 'avg';
        await unifyBothDecksBpm(mode);
      }
      showToast('BPM 연동 고정 ON — 한쪽 속도를 조절하면 두 트랙이 같은 BPM으로 함께 이동합니다');
    } else {
      showToast('BPM 연동 고정 OFF — 각 데크 속도를 독립적으로 조절합니다');
    }
  });
}

function renderDeckLaneOnBridge(deck, yTop, laneH) {
  const w = syncCanvas.width;
  const centerX = w / 2;
  const windowSec = 8.0; // +/- 4 seconds around center playhead
  const pxPerSec = w / windowSec;
  const dur = deck.getDuration();
  const cur = deck.getCurrentTime();
  const midY = yTop + laneH / 2;

  if (!deck.rgbWaveform || dur <= 0) {
    syncCtx.strokeStyle = 'rgba(130, 198, 242, 0.18)';
    syncCtx.beginPath();
    syncCtx.moveTo(0, midY);
    syncCtx.lineTo(w, midY);
    syncCtx.stroke();
    return;
  }

  const { peaks, low, mid, high } = deck.rgbWaveform;
  const totalBars = peaks.length;
  const cols = 180;
  const colW = w / cols;

  for (let c = 0; c < cols; c++) {
    const x = c * colW;
    const tAtX = cur + (x - centerX) / pxPerSec;
    if (tAtX < 0 || tAtX > dur) continue;

    const pos = (tAtX / dur) * (totalBars - 1);
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const idx2 = Math.min(totalBars - 1, idx + 1);

    const amp = (peaks[idx] * (1 - frac) + peaks[idx2] * frac) * (laneH * 0.45);
    const l = low[idx] * (1 - frac) + low[idx2] * frac;
    const m = mid[idx] * (1 - frac) + mid[idx2] * frac;
    const hi = high[idx] * (1 - frac) + high[idx2] * frac;

    const r = Math.min(255, Math.round(248 * l + 75 * m + 40 * hi));
    const g = Math.min(255, Math.round(78 * l + 225 * m + 205 * hi));
    const b = Math.min(255, Math.round(58 * l + 130 * m + 252 * hi));

    syncCtx.fillStyle = `rgb(${r}, ${g}, ${b})`;
    syncCtx.fillRect(x, midY - amp, Math.max(2, colW - 1), amp * 2);
  }

  // Beat-grid vertical tick lines
  const baseBpm = deck.baseBpm;
  if (baseBpm && baseBpm > 40) {
    const secPerBeat = 60 / baseBpm;
    const firstBeatIdx = Math.floor((cur - windowSec / 2 - deck.beatOffset) / secPerBeat);
    const lastBeatIdx = Math.ceil((cur + windowSec / 2 - deck.beatOffset) / secPerBeat);
    for (let bi = firstBeatIdx; bi <= lastBeatIdx; bi++) {
      const beatTime = deck.beatOffset + bi * secPerBeat;
      if (beatTime < 0 || beatTime > dur) continue;
      const bx = centerX + (beatTime - cur) * pxPerSec;
      const isBarDownbeat = ((bi % 4) + 4) % 4 === 0;
      syncCtx.fillStyle = isBarDownbeat ? 'rgba(255, 255, 255, 0.68)' : 'rgba(255, 255, 255, 0.22)';
      syncCtx.fillRect(bx, yTop, isBarDownbeat ? 1.6 : 1, laneH);
    }
  }
}

function updateDualSyncBridge() {
  const bpmA = deckA.getEffectiveBpm();
  const bpmB = deckB.getEffectiveBpm();
  const keyA = deckA.getEffectiveCamelot();
  const keyB = deckB.getEffectiveCamelot();
  bridgeTagA.textContent = deckA.isAnalyzingBpm
    ? 'A · 분석중...'
    : `A · ${bpmA ? bpmA.toFixed(1) : '--.-'}${keyA ? ` · ${keyA}` : ' BPM'}`;
  bridgeTagB.textContent = deckB.isAnalyzingBpm
    ? 'B · 분석중...'
    : `B · ${bpmB ? bpmB.toFixed(1) : '--.-'}${keyB ? ` · ${keyB}` : ' BPM'}`;
  updateBpmMatchStatusUI();

  const h = syncCanvas.height;
  const half = Math.floor((h - 2) / 2);
  syncCtx.clearRect(0, 0, syncCanvas.width, h);
  renderDeckLaneOnBridge(deckA, 0, half);
  syncCtx.fillStyle = 'rgba(255, 255, 255, 0.14)';
  syncCtx.fillRect(0, half + 0.5, syncCanvas.width, 1);
  renderDeckLaneOnBridge(deckB, half + 2, half);
}

// Harmonic KEY MATCH (Camelot Wheel + SignalsmithStretch WASM) & Bridge Zoom
const btnKeyMatch = document.getElementById('btn-key-match');
const btnBridgeZoom = document.getElementById('btn-bridge-zoom');
const dualSyncBridgeEl = document.getElementById('dual-sync-bridge');

if (btnKeyMatch) {
  btnKeyMatch.addEventListener('click', async () => {
    const ready = await ensureBothTracksBpmAnalyzed();
    if (!ready) return;
    const refDeck = deckB.isPlaying && !deckA.isPlaying ? deckB : deckA;
    const targetDeck = refDeck === deckA ? deckB : deckA;
    const refCam = refDeck.getEffectiveCamelot();
    const tgtCam = targetDeck.camelotKey;
    if (!refCam || !tgtCam) {
      showToast('두 트랙의 조성(Key)을 아직 감지하지 못했습니다.');
      return;
    }
    const shift = computeSemitoneShiftForCamelot(tgtCam, refCam);
    targetDeck.setSemitones(shift, { silent: true });
    const sign = shift > 0 ? `+${shift}` : String(shift);
    showToast(
      `KEY 맞춤 완료 → Deck ${targetDeck.id}을 ${sign} 반음 이동해 Deck ${refDeck.id} (${refCam})와 화음 일치!`
    );
  });
}

if (btnBridgeZoom && dualSyncBridgeEl) {
  btnBridgeZoom.addEventListener('click', () => {
    const zoomed = dualSyncBridgeEl.classList.toggle('zoomed');
    btnBridgeZoom.classList.toggle('active', zoomed);
    btnBridgeZoom.setAttribute('aria-pressed', String(zoomed));
    btnBridgeZoom.textContent = zoomed ? '축소' : '확대';
    syncCanvas.height = zoomed ? 92 : 42;
  });
}

// Mobile Quick View Switcher (<= 900px)
const mobileTabBtns = Array.from(document.querySelectorAll('.mobile-tab-btn'));
function setMobileView(view) {
  document.body.dataset.mobileView = view;
  mobileTabBtns.forEach((b) => b.classList.toggle('active', b.dataset.mobileView === view));
}
mobileTabBtns.forEach((btn) => {
  btn.addEventListener('click', () => setMobileView(btn.dataset.mobileView || 'A'));
});
setMobileView('A');

function restoreSessionPrefs() {
  if (typeof sessionPrefs.lampOn === 'boolean') {
    document.body.classList.toggle('lamp-on', sessionPrefs.lampOn);
    btnLamp.classList.toggle('active', sessionPrefs.lampOn);
  }
  if (typeof sessionPrefs.autoGain === 'boolean' && btnAutoGain) {
    audioEngine.setAutoGainEnabled(sessionPrefs.autoGain);
    btnAutoGain.classList.toggle('active', sessionPrefs.autoGain);
    btnAutoGain.setAttribute('aria-pressed', String(sessionPrefs.autoGain));
  }
  if (sessionPrefs.mixStyle && btnMixStyle) {
    const idx = MIX_STYLES.findIndex((s) => s.id === sessionPrefs.mixStyle);
    if (idx >= 0) {
      mixStyleIdx = idx;
      btnMixStyle.textContent = MIX_STYLES[idx].label;
      btnMixStyle.classList.toggle('active', MIX_STYLES[idx].id === 'smart');
    }
  }
  if (sessionPrefs.xfadeCurve && btnXfadeCurve) {
    xfadeCurve = sessionPrefs.xfadeCurve === 'sharp' ? 'sharp' : 'smooth';
    btnXfadeCurve.textContent = xfadeCurve === 'smooth' ? '스무스' : '빠른컷';
    btnXfadeCurve.classList.toggle('active', xfadeCurve === 'sharp');
  }
  if (typeof sessionPrefs.fadeDurIdx === 'number' && PHRASE_BARS[sessionPrefs.fadeDurIdx]) {
    fadeDurIdx = sessionPrefs.fadeDurIdx;
    btnFadeDur.textContent = `${PHRASE_BARS[fadeDurIdx]}마디`;
  }
  if (typeof sessionPrefs.crackleEnabled === 'boolean') {
    btnCrackle.classList.toggle('active', sessionPrefs.crackleEnabled);
    btnCrackle.textContent = sessionPrefs.crackleEnabled ? 'ON' : 'OFF';
    btnCrackle.setAttribute('aria-pressed', String(sessionPrefs.crackleEnabled));
  }
}

// ==================== 60FPS HARDWARE LOOP WITH HIDDEN-TAB GUARD ====================
let lastFrameMs = performance.now();
function masterLoop(nowMs) {
  const dt = Math.min(0.08, (nowMs - lastFrameMs) / 1000);
  lastFrameMs = nowMs;
  const nowSec = nowMs / 1000;
  const isVisible = !document.hidden;

  deckA.updateFrame(dt, nowSec, isVisible);
  deckB.updateFrame(dt, nowSec, isVisible);

  if (isVisible) {
    stepSmartTransition(nowMs);
    updateDualSyncBridge();
    if (limiterLedEl) {
      limiterLedEl.classList.toggle('limiting', audioEngine.getLimiterReductionDb() < -0.6);
    }
    if (audioEngine.isRecording) {
      const recSec = Math.floor(audioEngine.getRecordingElapsedSeconds());
      const rm = String(Math.floor(recSec / 60)).padStart(2, '0');
      const rs = String(recSec % 60).padStart(2, '0');
      recLabelEl.textContent = `REC ${rm}:${rs}`;
    }
  }

  requestAnimationFrame(masterLoop);
}

initMixerSliders();
restoreSessionPrefs();
applyCrossfader(0);
syncEarRoutingSummary();
loadCrateFromServer();
requestAnimationFrame(masterLoop);
