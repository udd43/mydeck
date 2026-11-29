import { audioEngine } from './audioEngine.js';
import { shiftCamelotBySemitones } from './shared/audioAnalysis.mjs';

export function parseYouTubeId(input) {
  if (!input) return null;
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;

  try {
    const url = new URL(trimmed);
    const host = url.hostname.replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && id.length >= 11 ? id.slice(0, 11) : null;
    }
    if (host.endsWith('youtube.com')) {
      const v = url.searchParams.get('v');
      if (v && v.length >= 11) return v.slice(0, 11);
      const parts = url.pathname.split('/').filter(Boolean);
      const markerIdx = parts.findIndex((p) => ['shorts', 'embed', 'live', 'v'].includes(p));
      if (markerIdx !== -1 && parts[markerIdx + 1]) {
        return parts[markerIdx + 1].slice(0, 11);
      }
    }
  } catch {
    const regexMatch = trimmed.match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([a-zA-Z0-9_-]{11})/);
    if (regexMatch) return regexMatch[1];
  }
  return null;
}

function resolveBestYouTubeThumb(videoId) {
  return new Promise((resolve) => {
    const maxRes = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
    const hq = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 200) {
        resolve({ url: maxRes, isLetterboxed43: false });
      } else {
        resolve({ url: hq, isLetterboxed43: true });
      }
    };
    img.onerror = () => resolve({ url: hq, isLetterboxed43: true });
    img.src = maxRes;
  });
}

export async function fetchYouTubeMeta(videoId) {
  const bestThumb = await resolveBestYouTubeThumb(videoId);
  try {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`);
    if (res.ok) {
      const data = await res.json();
      return {
        title: data.title || `YouTube Track (${videoId})`,
        artist: data.author_name || 'YouTube',
        thumbnail: bestThumb.url,
        isLetterboxed43: bestThumb.isLetterboxed43
      };
    }
  } catch {}
  return {
    title: `YouTube Vinyl (${videoId})`,
    artist: 'YouTube',
    thumbnail: bestThumb.url,
    isLetterboxed43: bestThumb.isLetterboxed43
  };
}

function extractMp3CoverBlobUrl(arrayBuffer) {
  try {
    const bytes = new Uint8Array(arrayBuffer);
    if (bytes.length < 14 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) {
      return null;
    }
    const version = bytes[3];
    const tagSize =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    const limit = Math.min(bytes.length, 10 + tagSize);
    let offset = 10;

    while (offset + 10 < limit) {
      const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const frameSize =
        version === 4
          ? ((bytes[offset + 4] & 0x7f) << 21) |
            ((bytes[offset + 5] & 0x7f) << 14) |
            ((bytes[offset + 6] & 0x7f) << 7) |
            (bytes[offset + 7] & 0x7f)
          : (bytes[offset + 4] << 24) |
            (bytes[offset + 5] << 16) |
            (bytes[offset + 6] << 8) |
            bytes[offset + 7];

      if (frameSize <= 0 || offset + 10 + frameSize > limit) break;

      if (id === 'APIC') {
        const start = offset + 10;
        const end = start + frameSize;
        const encoding = bytes[start];
        let p = start + 1;
        let mime = '';
        while (p < end && bytes[p] !== 0) mime += String.fromCharCode(bytes[p++]);
        p += 2;
        if (encoding === 1 || encoding === 2) {
          while (p + 1 < end && !(bytes[p] === 0 && bytes[p + 1] === 0)) p += 2;
          p += 2;
        } else {
          while (p < end && bytes[p] !== 0) p++;
          p++;
        }
        if (p < end) {
          const imgBytes = bytes.slice(p, end);
          const blob = new Blob([imgBytes], { type: mime || 'image/jpeg' });
          return URL.createObjectURL(blob);
        }
      }
      offset += 10 + frameSize;
    }
  } catch {}
  return null;
}

function generateVinylCoverDataUrl(title, deckId) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');

  let hash = 0;
  for (let i = 0; i < title.length; i++) {
    hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
  }
  const hue1 = deckId === 'A' ? (hash % 36) + 196 : (hash % 44) + 218;
  const hue2 = (hue1 + 28) % 360;

  const grad = ctx.createRadialGradient(180, 150, 30, 256, 256, 310);
  grad.addColorStop(0, `hsl(${hue1}, 54%, 38%)`);
  grad.addColorStop(0.55, `hsl(${hue2}, 42%, 20%)`);
  grad.addColorStop(1, `hsl(${hue1}, 28%, 9%)`);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);

  ctx.strokeStyle = 'rgba(208, 228, 245, 0.22)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(256, 256, 198, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(208, 228, 245, 0.1)';
  ctx.lineWidth = 14;
  ctx.beginPath();
  ctx.arc(256, 256, 148, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = 'rgba(238, 243, 248, 0.94)';
  ctx.textAlign = 'center';
  ctx.font = '700 22px Pretendard, sans-serif';
  const short = title.length > 22 ? title.slice(0, 22) + '…' : title;
  ctx.fillText(short, 256, 186);

  ctx.fillStyle = 'rgba(155, 206, 238, 0.85)';
  ctx.font = '600 14px monospace';
  ctx.fillText(`AT-NIGHT STUDIO · DECK ${deckId}`, 256, 336);

  return canvas.toDataURL('image/jpeg', 0.88);
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const mins = Math.floor(sec / 60);
  const secs = Math.floor(sec % 60);
  const tenths = Math.floor((sec % 1) * 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

function formatRemain(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const mins = Math.floor(sec / 60);
  const secs = Math.floor(sec % 60);
  return `-${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export class TurntableDeck {
  static SPEED_RANGES = [
    {
      id: 'wide',
      label: '±50%',
      desc: '0.50x ~ 1.50x',
      min: 0.5,
      max: 1.5,
      step: 0.005,
      nudge: 0.05,
      snap: 0.008,
      ticks: [
        { text: '0.5' },
        { text: '·' },
        { text: '1.0', zero: true },
        { text: '·' },
        { text: '1.5' }
      ]
    },
    {
      id: 'max',
      label: '2.0x',
      desc: '0.50x ~ 2.00x',
      min: 0.5,
      max: 2.0,
      step: 0.01,
      nudge: 0.05,
      snap: 0.012,
      ticks: [
        { text: '0.5' },
        { text: '1.0', zero: true },
        { text: '1.5' },
        { text: '2.0' }
      ]
    },
    {
      id: 'fine',
      label: '±16%',
      desc: '0.84x ~ 1.16x 정밀 DJ 피치',
      min: 0.84,
      max: 1.16,
      step: 0.002,
      nudge: 0.01,
      snap: 0.004,
      ticks: [
        { text: '-16' },
        { text: '-8' },
        { text: '0', zero: true },
        { text: '+8' },
        { text: '+16' }
      ]
    }
  ];

  constructor(
    id,
    {
      onToast,
      onCrateAdd,
      onEarChange,
      onTrackChange,
      onBpmChange,
      onSpeedChange,
      onCuesChange,
      onTrackEnded,
      onPlaylistUrlSubmit,
      onAddToDeckPlaylist,
      getOtherDeck
    }
  ) {
    this.id = id;
    this.onToast = onToast;
    this.onCrateAdd = onCrateAdd;
    this.onEarChange = onEarChange;
    this.onTrackChange = onTrackChange;
    this.onBpmChange = onBpmChange;
    this.onSpeedChange = onSpeedChange;
    this.onCuesChange = onCuesChange;
    this.onTrackEnded = onTrackEnded;
    this.onPlaylistUrlSubmit = onPlaylistUrlSubmit;
    this.onAddToDeckPlaylist = onAddToDeckPlaylist;
    this.getOtherDeck = getOtherDeck;

    this.mode = 'empty';
    this.sourceKind = 'empty';
    this.isLoading = false;
    this.isPlaying = false;
    this.trackTitle = '';
    this.currentThumb = null;
    this.serverAudioUrl = null;
    this.crateItemId = null;
    this.lastLocalArrayBuffer = null;

    // Tempo, BPM, Musical Key (Camelot), Auto-Gain, Key Lock & Beat Loop
    this.rpm = 33;
    this.pitchRate = 1.0;
    this.speedRangeIdx = 0;
    this.baseBpm = null;
    this.originalDetectedBpm = null;
    this.isAnalyzingBpm = false;
    this.musicalKey = null;
    this.camelotKey = null;
    this.semitones = 0;
    this.autoGainDb = 0;
    this.beatOffset = 0;
    this.keyLock = false;
    this.loopBeats = 0; // 0 | 4 | 8
    this.loopStart = 0;
    this.loopEnd = 0;

    // Real-Time + AI 4-Stem State (Vocals / Drums / Bass / Other)
    this.vocalLevel = 1.0;
    this.vocalSolo = false;
    this.vocalPreset = 'full';
    this.stemState = 'none'; // 'none' | 'separating' | 'ready'
    this.aiStemsActive = false;
    this.has4Stems = false;
    this.mode4Stem = false;
    this.stem4Levels = { vocals: 1, drums: 1, bass: 1, other: 1 };
    this.stem4Muted = { vocals: false, drums: false, bass: false, other: false };
    this.stemUrls = { full: null, vocals: null, inst: null, drums: null, bass: null, other: null };
    this._lastStemSyncSec = 0;

    this.channelVol = 0.9;
    this.crossGain = 1.0;
    this.fadeEnv = 1.0;
    this.autoBassCutDb = 0;
    this.autoMidCutDb = 0;
    this.autoHighCutDb = 0;
    this.autoFilter = 0;
    this.autoVocalScale = 1.0;
    this.autoStemScale = null;
    this.autoLoopActive = false;
    this.eqColor = { sub: 0, vocal: 0, air: 0, trim: 0 };
    this.introSec = 0;
    this.outroSec = null;
    this.cueMonitor = id === 'B';
    this.eq = { low: 0, mid: 0, high: 0, filter: 0 };

    this.mainCue = 0;
    this.hotCues = [null, null, null];
    this.hotCueDeleteMode = false;

    this.angle = id === 'A' ? 0 : 140;
    this.angularVel = 0;
    this.isScratching = false;
    this.wasPlayingBeforeScratch = false;
    this.lastPointerAngle = 0;
    this.rgbWaveform = null;
    this.showVideo = false;
    this.loadToken = 0;

    this.audio = new Audio();
    this.audio.crossOrigin = 'anonymous';
    this.audio.preload = 'auto';

    this.instAudio = new Audio();
    this.instAudio.crossOrigin = 'anonymous';
    this.instAudio.preload = 'auto';

    this.vocalsAudio = new Audio();
    this.vocalsAudio.crossOrigin = 'anonymous';
    this.vocalsAudio.preload = 'auto';

    this.drumsAudio = new Audio();
    this.drumsAudio.crossOrigin = 'anonymous';
    this.drumsAudio.preload = 'auto';

    this.bassAudio = new Audio();
    this.bassAudio.crossOrigin = 'anonymous';
    this.bassAudio.preload = 'auto';

    this.otherAudio = new Audio();
    this.otherAudio.crossOrigin = 'anonymous';
    this.otherAudio.preload = 'auto';

    this.blobUrl = null;
    this.coverBlobUrl = null;

    this.ytPlayer = null;
    this.ytReady = false;
    this.pendingVideoId = null;
    this.currentVideoId = null;

    this._cacheDom();
    this._bindEvents();
    this._applySpeedRangeUI();
    this._drawIdleWaveform();
    this.setEarPan(audioEngine.getDeckPanMode(id), { silent: true });
  }

  _cacheDom() {
    const s = this.id;
    this.elDeck = document.getElementById(`deck-${s}`);
    this.elVfd = document.getElementById(`vfd-${s}`);
    this.elModeTag = document.getElementById(`mode-tag-${s}`);
    this.elYtForm = document.getElementById(`yt-form-${s}`);
    this.elYtInput = document.getElementById(`yt-input-${s}`);
    this.elYtSubmit = document.getElementById(`yt-submit-${s}`);
    this.elMp3Input = document.getElementById(`mp3-input-${s}`);

    this.elTitle = document.getElementById(`title-${s}`);
    this.elBpmBadge = document.getElementById(`bpm-readout-${s}`);
    this.elKeyReadout = document.getElementById(`key-readout-${s}`);
    this.elKeyStepBtns = Array.from(document.querySelectorAll(`.key-step-btn[data-deck="${s}"]`));
    this.elSearchDropdown = document.getElementById(`yt-search-results-${s}`);
    this.elEarBadge = document.getElementById(`ear-badge-${s}`);
    this.elPitchReadout = document.getElementById(`pitch-readout-${s}`);
    this.elSeekBar = document.getElementById(`seek-bar-${s}`);
    this.elWaveCanvas = document.getElementById(`wave-${s}`);
    this.elLoopRegion = document.getElementById(`loop-region-${s}`);
    this.elProgress = document.getElementById(`progress-${s}`);
    this.elPlayhead = document.getElementById(`playhead-${s}`);
    this.elCueMarkers = document.getElementById(`cue-markers-${s}`);
    this.elStateDot = document.getElementById(`state-dot-${s}`);
    this.elStatus = document.getElementById(`status-${s}`);
    this.elElapsed = document.getElementById(`elapsed-${s}`);
    this.elDuration = document.getElementById(`duration-${s}`);
    this.elRemain = document.getElementById(`remain-${s}`);

    this.elPlatter = document.getElementById(`platter-${s}`);
    this.elRotor = document.getElementById(`rotor-${s}`);
    this.elLabelWrap = document.getElementById(`label-wrap-${s}`);
    this.elArtwork = document.getElementById(`artwork-${s}`);
    this.elTonearm = document.getElementById(`tonearm-${s}`);

    this.elPitchSlider = document.getElementById(`pitch-${s}`);
    this.elPitchReset = document.getElementById(`pitch-reset-${s}`);
    this.elPitchScale = document.getElementById(`pitch-scale-${s}`);
    this.elSpeedReset = document.getElementById(`speed-reset-${s}`);
    this.elSpeedRangeBtn = document.getElementById(`speed-range-${s}`);
    this.elSpeedStepBtns = Array.from(document.querySelectorAll(`.speed-step-btn[data-deck="${s}"]`));
    this.elPlayBtn = document.getElementById(`play-btn-${s}`);
    this.elCueBtn = document.getElementById(`cue-btn-${s}`);
    this.elSyncBtn = document.getElementById(`sync-btn-${s}`);
    this.elKeyLockBtn = document.getElementById(`keylock-btn-${s}`);
    this.elMonBtn = document.getElementById(`mon-btn-${s}`);
    this.elVideoBtn = document.getElementById(`video-btn-${s}`);
    this.elStemTriggerBtn = document.getElementById(`stem-trigger-${s}`);
    this.elStem4ToggleBtn = document.getElementById(`stem4-toggle-${s}`);
    this.elStem4Panel = document.getElementById(`stem4-panel-${s}`);
    this.elStem4Ranges = Array.from(document.querySelectorAll(`.stem4-range[data-deck="${s}"]`));
    this.elStem4MuteBtns = Array.from(document.querySelectorAll(`.stem4-mute-lbl[data-deck="${s}"]`));
    this.elVocalSlider = document.getElementById(`vocal-level-${s}`);
    this.elVocalVal = document.getElementById(`vocal-val-${s}`);

    this.elHotCueBtns = Array.from(document.querySelectorAll(`.hotcue-btn[data-deck="${s}"]`));
    this.elHotCueDelBtn = document.getElementById(`hotcue-del-${s}`);
    this.elLoopBtns = Array.from(document.querySelectorAll(`.loop-btn[data-deck="${s}"]`));
    this.elVocalPresetBtns = Array.from(document.querySelectorAll(`.vocal-preset-btn[data-deck="${s}"]`));
    this.elRpmBtns = Array.from(document.querySelectorAll(`.rpm-btn[data-deck="${s}"]`));
    this.elEarBtns = Array.from(document.querySelectorAll(`.ear-btn[data-deck="${s}"]`));

    this.elVuNeedle = document.getElementById(`vu-needle-${s}`);
    this.elVuPeak = document.getElementById(`vu-peak-${s}`);
    this.elLedSegs = Array.from(document.querySelectorAll(`#led-col-${s} .seg`));
  }

  initYouTubePlayer() {
    if (this.ytPlayer || !window.YT || !window.YT.Player) return;
    this.ytPlayer = new window.YT.Player(`yt-player-${this.id}`, {
      width: '440',
      height: '440',
      playerVars: {
        autoplay: 0,
        controls: 0,
        disablekb: 1,
        fs: 0,
        iv_load_policy: 3,
        modestbranding: 1,
        playsinline: 1,
        rel: 0,
        origin: window.location.origin
      },
      events: {
        onReady: () => {
          this.ytReady = true;
          this._applyOutputGains();
          if (this.pendingVideoId) {
            const vid = this.pendingVideoId;
            this.pendingVideoId = null;
            this.ytPlayer.cueVideoById(vid);
          }
        },
        onStateChange: (e) => {
          if (this.mode !== 'youtube-iframe') return;
          const YTS = window.YT.PlayerState;
          if (e.data === YTS.PLAYING) {
            this.isPlaying = true;
            this._applyPitchToBackend();
            this._applyOutputGains();
            this._syncTransportUI();
          } else if (e.data === YTS.PAUSED && !this.isScratching) {
            this.isPlaying = false;
            this._syncTransportUI();
          } else if (e.data === YTS.ENDED) {
            this.isPlaying = false;
            this._syncTransportUI();
            if (this.onTrackEnded) this.onTrackEnded(this);
          }
        },
        onError: (e) => {
          if (this.mode !== 'youtube-iframe') return;
          this.isPlaying = false;
          this._syncTransportUI();
          this.onToast(`Deck ${this.id}: 유튜브 외부 재생 제한 영상입니다 (코드 ${e.data}).`);
        }
      }
    });
  }

  _bindEvents() {
    this.elYtForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const raw = this.elYtInput.value.trim();
      if (!raw) return;
      if (/[?&]list=/.test(raw) && /^https?:\/\//i.test(raw) && this.onPlaylistUrlSubmit) {
        this.elYtInput.value = '';
        this._hideSearchDropdown();
        await this.onPlaylistUrlSubmit(this, raw);
      } else if (parseYouTubeId(raw)) {
        this.elYtInput.value = '';
        this._hideSearchDropdown();
        await this.loadYouTubeUrl(raw, { saveToCrate: true });
      } else {
        await this.searchYouTube(raw);
      }
    });

    document.addEventListener('click', (e) => {
      if (this.elSearchDropdown && !this.elSearchDropdown.hidden && !this.elVfd.contains(e.target)) {
        this._hideSearchDropdown();
      }
    });

    if (this.elKeyReadout) {
      this.elKeyReadout.addEventListener('click', () => {
        if (this.semitones !== 0) {
          this.setSemitones(0);
          this.onToast(`Deck ${this.id} 반음 키 시프트 초기화 (0st)`);
        }
      });
    }
    this.elKeyStepBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const delta = parseInt(btn.dataset.semidelta, 10) || 0;
        this.setSemitones(this.semitones + delta);
      });
    });

    if (this.elStem4ToggleBtn) {
      this.elStem4ToggleBtn.addEventListener('click', async () => {
        if (this.stemState !== 'ready') return;
        if (!this.has4Stems) {
          await this.requestStemSeparation({ want4Stems: true });
          if (!this.has4Stems) return;
        }
        const open = this.elStem4Panel ? this.elStem4Panel.hidden : false;
        if (this.elStem4Panel) this.elStem4Panel.hidden = !open;
        this.elStem4ToggleBtn.classList.toggle('active', open);
        if (open && !this.mode4Stem) {
          this._enable4StemMode(true);
        }
      });
    }

    this.elStem4Ranges.forEach((slider) => {
      slider.addEventListener('input', () => {
        const stem = slider.dataset.stem;
        const val = Math.max(0, Math.min(1, parseInt(slider.value, 10) / 100));
        this.stem4Levels[stem] = val;
        this.stem4Muted[stem] = val <= 0.01;
        this._apply4StemMix();
      });
      slider.addEventListener('dblclick', () => {
        const stem = slider.dataset.stem;
        slider.value = '100';
        this.stem4Levels[stem] = 1;
        this.stem4Muted[stem] = false;
        this._apply4StemMix();
      });
    });

    this.elStem4MuteBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const stem = btn.dataset.stem;
        this.stem4Muted[stem] = !this.stem4Muted[stem];
        if (!this.stem4Muted[stem] && this.stem4Levels[stem] <= 0.05) {
          this.stem4Levels[stem] = 1;
        }
        this._apply4StemMix();
      });
    });

    this.elMp3Input.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) await this.loadLocalFile(file, { uploadToCrate: true });
      e.target.value = '';
    });

    this.elDeck.addEventListener('dragover', (e) => {
      e.preventDefault();
      this.elDeck.classList.add('drag-over');
    });
    this.elDeck.addEventListener('dragleave', (e) => {
      if (!this.elDeck.contains(e.relatedTarget)) {
        this.elDeck.classList.remove('drag-over');
      }
    });
    this.elDeck.addEventListener('drop', async (e) => {
      e.preventDefault();
      this.elDeck.classList.remove('drag-over');
      const files = e.dataTransfer.files;
      if (files && files.length > 0) {
        await this.loadLocalFile(files[0], { uploadToCrate: true });
        return;
      }
      const text = e.dataTransfer.getData('text/plain');
      if (text && parseYouTubeId(text)) {
        await this.loadYouTubeUrl(text, { saveToCrate: true });
      }
    });

    this.audio.addEventListener('ended', () => {
      if (this._usesWebAudio() && !this.aiStemsActive && !this.audio.loop) {
        this.isPlaying = false;
        if (this.ytReady && this.ytPlayer && this.sourceKind === 'youtube') {
          try { this.ytPlayer.pauseVideo(); } catch {}
        }
        this._syncTransportUI();
        if (this.onTrackEnded) this.onTrackEnded(this);
      }
    });
    this.audio.addEventListener('play', () => {
      if (this._usesWebAudio() && !this.aiStemsActive) {
        this.isPlaying = true;
        this._syncCompanionVideo(true);
        this._syncTransportUI();
      }
    });
    this.audio.addEventListener('pause', () => {
      if (this._usesWebAudio() && !this.aiStemsActive && !this.isScratching) {
        this.isPlaying = false;
        this._syncCompanionVideo(false);
        this._syncTransportUI();
      }
    });

    const handleStemEnded = () => {
      if (this._usesWebAudio() && this.aiStemsActive && !this._primaryStemAudio().loop) {
        this.isPlaying = false;
        for (const el of this._allStemAudioEls()) {
          try { el.pause(); } catch {}
        }
        if (this.ytReady && this.ytPlayer && this.sourceKind === 'youtube') {
          try { this.ytPlayer.pauseVideo(); } catch {}
        }
        this._syncTransportUI();
        if (this.onTrackEnded) this.onTrackEnded(this);
      }
    };
    this.instAudio.addEventListener('ended', () => {
      if (!this.mode4Stem) handleStemEnded();
    });
    this.drumsAudio.addEventListener('ended', () => {
      if (this.mode4Stem) handleStemEnded();
    });
    this.instAudio.addEventListener('play', () => {
      if (this._usesWebAudio() && this.aiStemsActive) {
        this.isPlaying = true;
        this._syncCompanionVideo(true);
        this._syncTransportUI();
      }
    });
    this.instAudio.addEventListener('pause', () => {
      if (this._usesWebAudio() && this.aiStemsActive && !this.isScratching) {
        this.isPlaying = false;
        this._syncCompanionVideo(false);
        this._syncTransportUI();
      }
    });

    this.elPlayBtn.addEventListener('click', () => this.togglePlay());
    this.elTonearm.addEventListener('click', () => {
      audioEngine.triggerFX('needle');
      this.togglePlay();
    });
    this.elCueBtn.addEventListener('click', () => this.triggerMainCue());

    // BPM SYNC Button
    if (this.elSyncBtn) {
      this.elSyncBtn.addEventListener('click', () => this.syncToOtherDeck());
    }

    // BPM Badge: Click toggles ½x / 2x octave, Right-click re-analyzes BPM
    if (this.elBpmBadge) {
      this.elBpmBadge.addEventListener('click', () => this.toggleBpmOctave());
      this.elBpmBadge.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.analyzeBpm({ force: true });
      });
    }

    // KEY LOCK (Master Tempo) Button
    if (this.elKeyLockBtn) {
      this.elKeyLockBtn.addEventListener('click', () => {
        this.keyLock = !this.keyLock;
        this.elKeyLockBtn.classList.toggle('active', this.keyLock);
        this._applyPitchToBackend();
        this.onToast(
          this.keyLock
            ? `Deck ${this.id} KEY LOCK 켜짐 — 속도를 바꿔도 가수 원음정이 유지됩니다`
            : `Deck ${this.id} KEY LOCK 꺼짐 — 아날로그 바이닐 피치 모드`
        );
      });
    }

    // Beat Loop 4B / 8B Buttons
    this.elLoopBtns.forEach((btn) => {
      const beats = parseInt(btn.dataset.beats, 10);
      btn.addEventListener('click', () => this.toggleBeatLoop(beats));
    });

    // Real-Time + AI Vocal Reduction & Removal Controls
    this.elVocalPresetBtns.forEach((btn) => {
      btn.addEventListener('click', () => this.setVocalPreset(btn.dataset.vpreset));
    });
    if (this.elVocalSlider) {
      this.elVocalSlider.addEventListener('pointerdown', () => {
        audioEngine.ensureContext();
        this._ensureAudioStrip();
      });
      this.elVocalSlider.addEventListener('input', () => {
        this.setVocalSliderPercent(parseInt(this.elVocalSlider.value, 10));
      });
      this.elVocalSlider.addEventListener('dblclick', () => {
        this.setVocalPreset('full');
      });
    }
    if (this.elStemTriggerBtn) {
      this.elStemTriggerBtn.addEventListener('click', () => this.requestStemSeparation());
    }

    this.elHotCueBtns.forEach((btn) => {
      const slot = parseInt(btn.dataset.slot, 10);
      let holdTimer = null;
      let clearedByHold = false;

      btn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || this.hotCues[slot] === null || this.hotCueDeleteMode) return;
        clearedByHold = false;
        holdTimer = setTimeout(() => {
          clearedByHold = true;
          this.clearHotCue(slot);
        }, 520);
      });
      const cancelHold = () => {
        if (holdTimer) {
          clearTimeout(holdTimer);
          holdTimer = null;
        }
      };
      btn.addEventListener('pointerup', cancelHold);
      btn.addEventListener('pointerleave', cancelHold);
      btn.addEventListener('pointercancel', cancelHold);

      btn.addEventListener('click', (e) => {
        if (clearedByHold) {
          clearedByHold = false;
          return;
        }
        if (e.shiftKey || this.hotCueDeleteMode) {
          this.clearHotCue(slot);
        } else {
          this.triggerHotCue(slot);
        }
      });
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.clearHotCue(slot);
      });
    });

    if (this.elHotCueDelBtn) {
      this.elHotCueDelBtn.addEventListener('click', () => {
        const hasAny = this.hotCues.some((t) => t !== null);
        if (!hasAny) {
          this.hotCueDeleteMode = false;
          this._renderHotCues();
          return;
        }
        this.hotCueDeleteMode = !this.hotCueDeleteMode;
        this._renderHotCues();
        this.onToast(
          this.hotCueDeleteMode
            ? `Deck ${this.id} 핫큐 삭제 모드 — 지울 번호(1~3)를 클릭하세요`
            : `Deck ${this.id} 핫큐 삭제 모드 해제`
        );
      });
    }

    this.elRpmBtns.forEach((btn) => {
      btn.addEventListener('click', () => this.setRpm(parseInt(btn.dataset.rpm, 10)));
    });

    this.elEarBtns.forEach((btn) => {
      btn.addEventListener('click', () => this.setEarPan(btn.dataset.pan));
    });

    if (this.elMonBtn) {
      this.elMonBtn.classList.toggle('active', this.cueMonitor);
      this.elMonBtn.addEventListener('click', () => {
        this.cueMonitor = !this.cueMonitor;
        this.elMonBtn.classList.toggle('active', this.cueMonitor);
        this._applyOutputGains();
        this.refreshOutputBadge();
        if (audioEngine.multiDeviceMode === 'precue') {
          this.onToast(`Deck ${this.id} 이어폰 모니터(MON) ${this.cueMonitor ? '켜짐' : '꺼짐'}`);
        } else {
          this.onToast('오디오 출력 설정에서 [DJ 프리큐] 선택 시 이어폰 미리듣기로 작동합니다.');
        }
      });
    }

    this.elVideoBtn.addEventListener('click', () => {
      this.showVideo = !this.showVideo;
      this.elVideoBtn.classList.toggle('active', this.showVideo);
      this.elLabelWrap.classList.toggle('show-video', this.showVideo && this.sourceKind === 'youtube');
      if (this.showVideo && this.isPlaying) {
        this._syncCompanionVideo(true);
      }
    });

    this.elPitchSlider.addEventListener('input', () => {
      this.setPitch(parseFloat(this.elPitchSlider.value));
    });
    this.elPitchSlider.addEventListener('dblclick', () => {
      this.setPitch(1.0);
      this.onToast(`Deck ${this.id} 속도 원속도(1.00x)로 초기화`);
    });
    this.elPitchReset.addEventListener('click', () => {
      this.setPitch(1.0);
    });
    if (this.elSpeedReset) {
      this.elSpeedReset.addEventListener('click', () => {
        this.setPitch(1.0);
      });
    }
    if (this.elSpeedRangeBtn) {
      this.elSpeedRangeBtn.addEventListener('click', () => this.cycleSpeedRange());
    }
    this.elSpeedStepBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const dir = parseInt(btn.dataset.delta, 10) || 0;
        this.nudgeSpeed(dir);
      });
    });

    const seekFromPointer = (clientX) => {
      const dur = this.getDuration();
      if (!dur || dur <= 0) return;
      const rect = this.elSeekBar.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      this.seekTo(ratio * dur);
    };
    let seekingBar = false;
    this.elSeekBar.addEventListener('pointerdown', (e) => {
      if (this.mode === 'empty' || this.isLoading) return;
      seekingBar = true;
      this.elSeekBar.setPointerCapture(e.pointerId);
      seekFromPointer(e.clientX);
    });
    this.elSeekBar.addEventListener('pointermove', (e) => {
      if (seekingBar) seekFromPointer(e.clientX);
    });
    this.elSeekBar.addEventListener('pointerup', () => {
      seekingBar = false;
    });

    this._bindPlatterScratch();
  }

  _usesWebAudio() {
    return this.mode === 'mp3' || this.mode === 'youtube-stream';
  }

  _ensureAudioStrip() {
    const existed = Boolean(audioEngine.channels && audioEngine.channels[this.id]);
    const strip = audioEngine.createDeckStrip(this.id, this.audio, this.instAudio, this.vocalsAudio, {
      drums: this.drumsAudio,
      bass: this.bassAudio,
      other: this.otherAudio
    });
    if (!existed && strip) {
      this._pushEq();
      audioEngine.setDeckAutoGainDb(this.id, this.autoGainDb || 0);
      if (this.semitones) audioEngine.setDeckSemitones(this.id, this.semitones);
    }
    return strip;
  }

  _allStemAudioEls() {
    return this.mode4Stem
      ? [this.vocalsAudio, this.drumsAudio, this.bassAudio, this.otherAudio]
      : [this.instAudio, this.vocalsAudio];
  }

  _primaryStemAudio() {
    return this.mode4Stem ? this.drumsAudio : this.instAudio;
  }

  _hideSearchDropdown() {
    if (this.elSearchDropdown) {
      this.elSearchDropdown.hidden = true;
      this.elSearchDropdown.innerHTML = '';
    }
  }

  async searchYouTube(query) {
    if (!this.elSearchDropdown) return;
    this.elSearchDropdown.hidden = false;
    this.elSearchDropdown.innerHTML = `<div class="yt-search-empty">"${query.replace(/[<>&"]/g, '')}" 유튜브 검색 중...</div>`;
    try {
      const res = await fetch(`/api/yt-search?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      const items = Array.isArray(data && data.items) ? data.items : [];
      if (!items.length) {
        this.elSearchDropdown.innerHTML = `<div class="yt-search-empty">검색 결과가 없습니다.</div>`;
        return;
      }
      this.elSearchDropdown.innerHTML = '';
      items.forEach((item) => {
        const row = document.createElement('div');
        row.className = 'yt-search-row';
        const durStr = item.duration
          ? `${Math.floor(item.duration / 60)}:${String(item.duration % 60).padStart(2, '0')}`
          : '';

        const mainBtn = document.createElement('button');
        mainBtn.type = 'button';
        mainBtn.className = 'yt-search-item';
        mainBtn.innerHTML = `
          <span class="yt-search-thumb" style="background-image:url('${item.thumbnail}')"></span>
          <span class="yt-search-meta">
            <span class="yt-search-title"></span>
            <span class="yt-search-sub"></span>
          </span>
        `;
        mainBtn.querySelector('.yt-search-title').textContent = item.title;
        mainBtn.querySelector('.yt-search-sub').textContent = [item.artist, durStr, `youtu.be/${item.videoId}`]
          .filter(Boolean)
          .join(' · ');
        mainBtn.addEventListener('click', async () => {
          this.elYtInput.value = '';
          this._hideSearchDropdown();
          await this.loadYouTubeUrl(item.videoId, { saveToCrate: true, presetTitle: item.title });
        });

        const btnGroup = document.createElement('div');
        btnGroup.className = 'yt-search-row-actions';

        const btnCrate = document.createElement('button');
        btnCrate.type = 'button';
        btnCrate.className = 'mini-pad';
        btnCrate.textContent = '+보관함';
        btnCrate.title = '찾은 유튜브 링크를 LP 보관함에 바로 저장';
        btnCrate.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (this.onCrateAdd) {
            await this.onCrateAdd({
              type: 'youtube',
              title: item.title,
              artist: item.artist,
              videoId: item.videoId,
              url: item.url || `https://www.youtube.com/watch?v=${item.videoId}`,
              thumbnail: item.thumbnail
            });
            btnCrate.textContent = '담김 ✓';
            btnCrate.disabled = true;
            this.onToast(`LP 보관함에 저장됨: ${item.title}`);
          }
        });

        const btnPl = document.createElement('button');
        btnPl.type = 'button';
        btnPl.className = 'mini-pad';
        btnPl.textContent = `+${this.id}플리`;
        btnPl.title = `Deck ${this.id} 전용 플레이리스트에 추가`;
        btnPl.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (this.onAddToDeckPlaylist) {
            await this.onAddToDeckPlaylist(this.id, {
              type: 'youtube',
              title: item.title,
              artist: item.artist,
              videoId: item.videoId,
              url: item.url || `https://www.youtube.com/watch?v=${item.videoId}`,
              thumbnail: item.thumbnail
            });
            btnPl.textContent = '추가됨 ✓';
            btnPl.disabled = true;
          }
        });

        btnGroup.append(btnCrate, btnPl);
        row.append(mainBtn, btnGroup);
        this.elSearchDropdown.appendChild(row);
      });
    } catch {
      this.elSearchDropdown.innerHTML = `<div class="yt-search-empty">검색 중 오류가 발생했습니다.</div>`;
    }
  }

  setSemitones(val, { silent = false } = {}) {
    const clamped = Math.max(-6, Math.min(6, Math.round(val)));
    this.semitones = clamped;
    audioEngine.ensureContext();
    this._ensureAudioStrip();
    audioEngine.setDeckSemitones(this.id, clamped);
    this._updateKeyUI();
    if (!silent && this.mode !== 'empty') {
      const sign = clamped > 0 ? `+${clamped}` : String(clamped);
      const cam = this.getEffectiveCamelot();
      this.onToast(`Deck ${this.id} 키 시프트: ${sign} 반음${cam ? ` (${cam})` : ''}`);
    }
  }

  getEffectiveCamelot() {
    if (!this.camelotKey) return null;
    return shiftCamelotBySemitones(this.camelotKey, this.semitones);
  }

  _updateKeyUI() {
    if (!this.elKeyReadout) return;
    const cam = this.getEffectiveCamelot();
    const sign = this.semitones > 0 ? `+${this.semitones}` : this.semitones < 0 ? `${this.semitones}` : '';
    if (cam) {
      this.elKeyReadout.textContent = sign ? `${cam} ${sign}` : cam;
    } else if (sign) {
      this.elKeyReadout.textContent = `${sign}st`;
    } else {
      this.elKeyReadout.textContent = '--';
    }
    this.elKeyReadout.classList.toggle('shifted', this.semitones !== 0);
    this.elKeyReadout.classList.toggle('detected', Boolean(cam));
  }

  _apply4StemMix() {
    if (this.has4Stems && !this.mode4Stem) {
      this._enable4StemMode(true);
    }
    const effective = {};
    for (const k of ['vocals', 'drums', 'bass', 'other']) {
      effective[k] = this.stem4Muted[k] ? 0 : this.stem4Levels[k];
    }
    audioEngine.setDeck4StemLevels(this.id, effective);
    this.elStem4MuteBtns.forEach((btn) => {
      btn.classList.toggle('muted', Boolean(this.stem4Muted[btn.dataset.stem]));
    });
    this.elStem4Ranges.forEach((r) => {
      const k = r.dataset.stem;
      r.value = String(Math.round((this.stem4Muted[k] ? 0 : this.stem4Levels[k]) * 100));
    });
  }

  _enable4StemMode(enable) {
    if (!this.aiStemsActive || !this.has4Stems) return;
    if (this.mode4Stem === enable) return;
    const cur = this.getCurrentTime();
    this.mode4Stem = enable;
    if (enable) {
      for (const el of [this.vocalsAudio, this.drumsAudio, this.bassAudio, this.otherAudio]) {
        try { el.currentTime = cur; } catch {}
        if (this.isPlaying) el.play().catch(() => {});
      }
      try { this.instAudio.pause(); } catch {}
      audioEngine.setDeckAiBranch(this.id, true, { mode4Stem: true });
      this._apply4StemMix();
    } else {
      try { this.instAudio.currentTime = cur; } catch {}
      if (this.isPlaying) this.instAudio.play().catch(() => {});
      for (const el of [this.drumsAudio, this.bassAudio, this.otherAudio]) {
        try { el.pause(); } catch {}
      }
      audioEngine.setDeckAiBranch(this.id, true, { mode4Stem: false });
    }
  }

  _emitCuesChange() {
    if (this.onCuesChange) {
      this.onCuesChange(this, {
        id: this.crateItemId,
        videoId: this.currentVideoId,
        url: this.serverAudioUrl,
        hotCues: [...this.hotCues],
        mainCue: this.mainCue
      });
    }
  }

  _triggerDiscArrivalMotion() {
    this.elLabelWrap.classList.remove('disc-arriving');
    void this.elLabelWrap.offsetWidth;
    this.elLabelWrap.classList.add('disc-arriving');
  }

  _deactivateAiStems() {
    this.aiStemsActive = false;
    this.has4Stems = false;
    this.mode4Stem = false;
    for (const el of [this.instAudio, this.vocalsAudio, this.drumsAudio, this.bassAudio, this.otherAudio]) {
      try { el.pause(); } catch {}
      el.removeAttribute('src');
    }
    if (this.elStem4Panel) this.elStem4Panel.hidden = true;
    if (this.elStem4ToggleBtn) {
      this.elStem4ToggleBtn.hidden = true;
      this.elStem4ToggleBtn.classList.remove('active');
    }
    audioEngine.setDeckAiBranch(this.id, false);
  }

  _resetTrackFeatures(serverAudioUrl = null, presetBpm = null, extras = {}) {
    this._deactivateAiStems();
    this.serverAudioUrl = serverAudioUrl;
    this.crateItemId = extras.crateItemId || null;
    this.lastLocalArrayBuffer = null;
    this.baseBpm = presetBpm || null;
    this.originalDetectedBpm = presetBpm || null;
    this.musicalKey = extras.presetMusicalKey || null;
    this.camelotKey = extras.presetCamelot || null;
    this.autoGainDb = typeof extras.presetTrimDb === 'number' ? extras.presetTrimDb : 0;
    this.semitones = 0;
    this.isAnalyzingBpm = false;
    this.beatOffset = 0;
    this.introSec = 0;
    this.outroSec = null;
    this.fadeEnv = 1.0;
    this.autoBassCutDb = 0;
    this.autoMidCutDb = 0;
    this.autoHighCutDb = 0;
    this.autoFilter = 0;
    this.autoVocalScale = 1.0;
    this.autoStemScale = null;
    this.autoLoopActive = false;
    this.hotCueDeleteMode = false;
    this.clearBeatLoop();
    audioEngine.setDeckSemitones(this.id, 0);
    audioEngine.setDeckAutoGainDb(this.id, this.autoGainDb);
    audioEngine.setDeckFxSend(this.id, { echo: 0, reverb: 0 });
    this._updateBpmUI();
    this._updateKeyUI();

    this.stemState = 'none';
    this.stemUrls = { full: serverAudioUrl, vocals: null, inst: null, drums: null, bass: null, other: null };
    this.stem4Levels = { vocals: 1, drums: 1, bass: 1, other: 1 };
    this.stem4Muted = { vocals: false, drums: false, bass: false, other: false };
    this.vocalLevel = 1.0;
    this.vocalSolo = false;
    this.vocalPreset = 'full';
    audioEngine.setDeckVocalMix(this.id, { level: 1.0, solo: false });

    this._syncVocalUI();
    this._syncStemUI();
    this._updateBpmUI();
  }

  // ==================== BPM SYNC & BEAT LOOP ====================
  getEffectiveBpm() {
    if (!this.baseBpm) return null;
    const rpmFactor = this.rpm === 45 ? 1.25 : 1.0;
    return this.baseBpm * this.pitchRate * rpmFactor;
  }

  _updateBpmUI() {
    if (!this.elBpmBadge) return;
    if (this.isAnalyzingBpm) {
      this.elBpmBadge.textContent = '분석중...';
      this.elBpmBadge.classList.add('analyzing');
      return;
    }
    this.elBpmBadge.classList.remove('analyzing');
    const eff = this.getEffectiveBpm();
    this.elBpmBadge.textContent = eff ? `${eff.toFixed(1)} BPM` : '--.- BPM';
  }

  toggleBpmOctave() {
    if (this.mode === 'empty' || this.isLoading) return;
    if (!this.baseBpm) {
      this.analyzeBpm({ force: true });
      return;
    }
    const orig = this.originalDetectedBpm || this.baseBpm;
    const alt = orig < 105 ? Math.round(orig * 2 * 10) / 10 : Math.round((orig / 2) * 10) / 10;
    const isCurrentlyOrig = Math.abs(this.baseBpm - orig) < 0.2;
    this.baseBpm = isCurrentlyOrig ? alt : orig;
    this._updateBpmUI();
    if (this.onBpmChange) this.onBpmChange(this);
    this.onToast(`Deck ${this.id} BPM 옥타브 보정 → ${this.getEffectiveBpm().toFixed(1)} BPM`);
  }

  async analyzeBpm({ force = false, silent = false } = {}) {
    if (this.mode === 'empty' || this.isLoading) return null;
    if (!force && this.baseBpm) return this.baseBpm;
    if (this.mode === 'youtube-iframe') {
      if (!silent) {
        this.onToast(`Deck ${this.id}: 유튜브 기본(iframe) 모드에서는 오디오 BPM 분석이 제한됩니다.`);
      }
      return null;
    }

    const myToken = this.loadToken;
    this.isAnalyzingBpm = true;
    this._updateBpmUI();

    let detectedBpm = null;
    let detectedOffset = 0;
    let detectedKey = null;
    let detectedCamelot = null;
    let detectedTrimDb = null;

    try {
      if (this.serverAudioUrl) {
        const res = await fetch(`/api/analyze-bpm?audioUrl=${encodeURIComponent(this.serverAudioUrl)}`);
        if (res.ok) {
          const data = await res.json();
          if (data && data.ready) {
            if (data.bpm) {
              detectedBpm = data.bpm;
              detectedOffset = data.beatOffset || 0;
            }
            if (data.camelot) {
              detectedCamelot = data.camelot;
              detectedKey = data.musicalKey || null;
            }
            if (typeof data.trimDb === 'number') detectedTrimDb = data.trimDb;
          }
        }
      }

      if (!detectedBpm && this.lastLocalArrayBuffer) {
        const analysis = await audioEngine.analyzeAudioBufferFull(this.lastLocalArrayBuffer, 160);
        if (analysis) {
          if (analysis.bpm) {
            detectedBpm = analysis.bpm;
            detectedOffset = analysis.beatOffset || 0;
          }
          if (analysis.camelot) {
            detectedCamelot = analysis.camelot;
            detectedKey = analysis.musicalKey || null;
          }
          if (typeof analysis.trimDb === 'number') detectedTrimDb = analysis.trimDb;
        }
      } else if (!detectedBpm && this.mode === 'mp3' && this.audio.src) {
        const r = await fetch(this.audio.src);
        const buf = await r.arrayBuffer();
        const analysis = await audioEngine.analyzeAudioBufferFull(buf, 160);
        if (analysis) {
          if (analysis.bpm) {
            detectedBpm = analysis.bpm;
            detectedOffset = analysis.beatOffset || 0;
          }
          if (analysis.camelot) {
            detectedCamelot = analysis.camelot;
            detectedKey = analysis.musicalKey || null;
          }
          if (typeof analysis.trimDb === 'number') detectedTrimDb = analysis.trimDb;
        }
      }
    } catch {}

    if (myToken !== this.loadToken) return null;
    this.isAnalyzingBpm = false;

    if (detectedCamelot) {
      this.camelotKey = detectedCamelot;
      this.musicalKey = detectedKey;
      this._updateKeyUI();
    }
    if (typeof detectedTrimDb === 'number') {
      this.autoGainDb = detectedTrimDb;
      audioEngine.setDeckAutoGainDb(this.id, this.autoGainDb);
    }

    if (detectedBpm) {
      this.baseBpm = detectedBpm;
      this.originalDetectedBpm = detectedBpm;
      this.beatOffset = detectedOffset;
      this._updateBpmUI();
      if (this.onBpmChange) this.onBpmChange(this);
      if (!silent) {
        const keyStr = this.camelotKey ? ` · Key ${this.camelotKey}` : '';
        this.onToast(`Deck ${this.id} 분석 완료: ${this.getEffectiveBpm().toFixed(1)} BPM${keyStr}`);
      }
      return this.baseBpm;
    }

    this._updateBpmUI();
    if (!silent) {
      this.onToast(`Deck ${this.id}: 뚜렷한 비트를 감지하지 못했습니다.`);
    }
    return null;
  }

  matchToTargetBpm(targetBpm, { phaseRefDeck = null, allowHalfDouble = true } = {}) {
    if (!this.baseBpm || !targetBpm || !Number.isFinite(targetBpm)) return null;
    const myBaseWithRpm = this.baseBpm * (this.rpm === 45 ? 1.25 : 1.0);
    const rawRatio = targetBpm / myBaseWithRpm;

    let bestTarget = targetBpm;
    if (allowHalfDouble && (rawRatio < 0.65 || rawRatio > 1.55)) {
      const candidates = [targetBpm, targetBpm * 0.5, targetBpm * 2.0];
      for (const c of candidates) {
        if (Math.abs(Math.log(c / myBaseWithRpm)) < Math.abs(Math.log(bestTarget / myBaseWithRpm))) {
          bestTarget = c;
        }
      }
    }

    const neededRate = Math.max(0.5, Math.min(2.0, bestTarget / myBaseWithRpm));
    this.setPitch(neededRate, { fromSync: true });

    // Phase-align beat grid smoothly if both decks are playing
    if (phaseRefDeck && this.isPlaying && phaseRefDeck.isPlaying) {
      const beatSec = 60 / bestTarget;
      const otherPhase = ((phaseRefDeck.getCurrentTime() - phaseRefDeck.beatOffset) % beatSec + beatSec) % beatSec;
      const myCur = this.getCurrentTime();
      const myPhase = ((myCur - this.beatOffset) % beatSec + beatSec) % beatSec;
      let diff = otherPhase - myPhase;
      if (diff > beatSec / 2) diff -= beatSec;
      if (diff < -beatSec / 2) diff += beatSec;
      const aligned = Math.max(0, myCur + diff);
      if (Math.abs(diff) > 0.025) this.seekTo(aligned);
    }

    return this.getEffectiveBpm();
  }

  async syncToOtherDeck() {
    const other = this.getOtherDeck ? this.getOtherDeck() : null;
    if (!other || other.mode === 'empty') {
      this.onToast('반대쪽 턴테이블에 곡을 먼저 올려주세요.');
      return;
    }
    if (this.mode === 'empty') {
      this.onToast(`Deck ${this.id}에 곡을 먼저 올려주세요.`);
      return;
    }
    if (!other.baseBpm) await other.analyzeBpm({ silent: true });
    if (!this.baseBpm) await this.analyzeBpm({ silent: true });

    const targetBpm = other.getEffectiveBpm();
    if (!targetBpm || !this.baseBpm) {
      this.onToast('두 트랙의 BPM을 분석할 수 없습니다.');
      return;
    }

    this.matchToTargetBpm(targetBpm, { phaseRefDeck: other });
    this.onToast(
      `Deck ${this.id} BPM SYNC 완료 → ${this.getEffectiveBpm().toFixed(1)} BPM (${this.pitchRate.toFixed(2)}x)`
    );
  }

  toggleBeatLoop(beats) {
    if (this.mode === 'empty' || this.isLoading) return;
    if (this.loopBeats === beats) {
      this.clearBeatLoop();
      this.onToast(`Deck ${this.id} 구간 루프 해제`);
      return;
    }

    const effBpm = this.getEffectiveBpm() || 110;
    const secPerBeat = (60 / effBpm) * this.pitchRate;
    const cur = this.getCurrentTime();
    const dur = this.getDuration();
    const loopLen = secPerBeat * beats;

    this.loopBeats = beats;
    this.loopStart = cur;
    this.loopEnd = dur > 0 ? Math.min(dur - 0.02, cur + loopLen) : cur + loopLen;
    this._renderLoopUI();
    this.onToast(`Deck ${this.id} ${beats}박자 구간 반복(Loop) 활성화`);
  }

  clearBeatLoop() {
    this.loopBeats = 0;
    this.loopStart = 0;
    this.loopEnd = 0;
    this.autoLoopActive = false;
    this._renderLoopUI();
  }

  engageAutoOutroLoop(beats = 16) {
    if (this.mode === 'empty' || this.isLoading || !this.baseBpm) return false;
    const dur = this.getDuration();
    if (!dur || dur < 16) return false;
    const beatSec = 60 / this.baseBpm;
    const loopLen = beatSec * beats;
    const cur = this.getCurrentTime();
    const off = this.beatOffset || 0;
    const barLen = beatSec * 4;
    let start = off + Math.floor((cur - off) / barLen) * barLen;
    if (start < 0) start = Math.max(0, cur);
    if (start + loopLen > dur - 0.5) {
      start = Math.max(0, dur - 0.6 - loopLen);
    }
    this.loopBeats = beats;
    this.loopStart = start;
    this.loopEnd = Math.min(dur - 0.05, start + loopLen);
    this.autoLoopActive = true;
    this._renderLoopUI();
    return true;
  }

  releaseAutoOutroLoop() {
    if (this.autoLoopActive) {
      this.clearBeatLoop();
    }
  }

  _renderLoopUI() {
    this.elLoopBtns.forEach((btn) => {
      btn.classList.toggle('active', parseInt(btn.dataset.beats, 10) === this.loopBeats);
    });
    const dur = this.getDuration();
    if (this.elLoopRegion) {
      if (this.loopBeats > 0 && dur > 0) {
        const leftPct = (this.loopStart / dur) * 100;
        const widthPct = Math.max(0.8, ((this.loopEnd - this.loopStart) / dur) * 100);
        this.elLoopRegion.style.left = `${leftPct.toFixed(2)}%`;
        this.elLoopRegion.style.width = `${widthPct.toFixed(2)}%`;
        this.elLoopRegion.hidden = false;
      } else {
        this.elLoopRegion.hidden = true;
      }
    }
  }

  // ==================== REAL-TIME DSP + AI VOCAL REDUCTION & REMOVAL ====================
  setVocalPreset(preset, { silent = false } = {}) {
    if (this.mode === 'youtube-iframe') {
      if (!silent) {
        this.onToast('외부 추출 제한 영상(기본 플레이어 모드)에서는 보컬 감소·제거가 제한됩니다.');
      }
      return;
    }

    audioEngine.ensureContext();
    this._ensureAudioStrip();

    if (preset === 'reduce') {
      this.vocalSolo = false;
      this.vocalLevel = 0.32;
      this.vocalPreset = 'reduce';
    } else if (preset === 'remove') {
      this.vocalSolo = false;
      this.vocalLevel = 0.0;
      this.vocalPreset = 'remove';
    } else if (preset === 'solo') {
      this.vocalSolo = true;
      this.vocalPreset = 'solo';
    } else {
      this.vocalSolo = false;
      this.vocalLevel = 1.0;
      this.vocalPreset = 'full';
    }

    audioEngine.setDeckVocalMix(this.id, {
      level: this.vocalLevel,
      solo: this.vocalSolo
    });
    this._syncVocalUI();

    if (!silent) {
      const engineTag = this.aiStemsActive ? 'AI 무손실' : '실시간 DSP';
      const labels = {
        full: `원곡 보컬 100% 복원`,
        reduce: `보컬 감소 (32% · ${engineTag}) — 킥·베이스 유지`,
        remove: `보컬 제거 MR 모드 (0% · ${engineTag})`,
        solo: `보컬 솔로 강조 (${engineTag})`
      };
      this.onToast(`Deck ${this.id}: ${labels[this.vocalPreset]}`);
    }
  }

  setVocalSliderPercent(pct) {
    if (this.mode === 'youtube-iframe') return;
    const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 100));
    this.vocalSolo = false;
    this.vocalLevel = clamped / 100;

    if (clamped >= 97) this.vocalPreset = 'full';
    else if (clamped <= 3) this.vocalPreset = 'remove';
    else if (clamped >= 25 && clamped <= 42) this.vocalPreset = 'reduce';
    else this.vocalPreset = 'custom';

    audioEngine.setDeckVocalMix(this.id, {
      level: this.vocalLevel,
      solo: false
    });
    this._syncVocalUI();
  }

  _syncVocalUI() {
    this.elVocalPresetBtns.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.vpreset === this.vocalPreset);
    });
    const pct = Math.round(this.vocalLevel * 100);
    if (this.elVocalSlider && !this.vocalSolo) {
      this.elVocalSlider.value = String(pct);
    }
    if (this.elVocalVal) {
      if (this.vocalSolo) this.elVocalVal.textContent = 'SOLO';
      else if (pct === 0) this.elVocalVal.textContent = 'MR 0%';
      else this.elVocalVal.textContent = `${pct}%`;
    }
  }

  async _checkCachedStems(audioUrl, expectedToken) {
    if (!audioUrl) return;
    try {
      const res = await fetch(`/api/stems?audioUrl=${encodeURIComponent(audioUrl)}`);
      const data = await res.json();
      if (expectedToken === this.loadToken && data && data.ready && data.vocalsUrl && data.instUrl) {
        await this._activateAiStems(data, expectedToken);
      }
    } catch {}
  }

  async _activateAiStems(stemData, expectedToken = this.loadToken) {
    const instUrl = stemData.instUrl;
    const vocalsUrl = stemData.vocalsUrl;
    const has4 = Boolean(stemData.has4Stems && stemData.drumsUrl && stemData.bassUrl && stemData.otherUrl);

    this.stemUrls.inst = instUrl;
    this.stemUrls.vocals = vocalsUrl;
    this.stemUrls.drums = has4 ? stemData.drumsUrl : null;
    this.stemUrls.bass = has4 ? stemData.bassUrl : null;
    this.stemUrls.other = has4 ? stemData.otherUrl : null;

    this.instAudio.loop = this.audio.loop;
    this.vocalsAudio.loop = this.audio.loop;
    this.instAudio.src = instUrl;
    this.vocalsAudio.src = vocalsUrl;
    this.instAudio.load();
    this.vocalsAudio.load();

    const waitReady = (mediaEl) =>
      new Promise((resolve) => {
        if (mediaEl.readyState >= 3) {
          resolve();
          return;
        }
        const done = () => {
          clearTimeout(timer);
          mediaEl.removeEventListener('canplay', done);
          mediaEl.removeEventListener('error', done);
          resolve();
        };
        const timer = setTimeout(done, 8000);
        mediaEl.addEventListener('canplay', done, { once: true });
        mediaEl.addEventListener('error', done, { once: true });
      });

    const loaders = [waitReady(this.instAudio), waitReady(this.vocalsAudio)];
    if (has4) {
      for (const [el, url] of [
        [this.drumsAudio, stemData.drumsUrl],
        [this.bassAudio, stemData.bassUrl],
        [this.otherAudio, stemData.otherUrl]
      ]) {
        el.loop = this.audio.loop;
        el.src = url;
        el.load();
        loaders.push(waitReady(el));
      }
    }

    await Promise.all(loaders);
    if (expectedToken !== this.loadToken) return false;

    this._ensureAudioStrip();
    const syncTime = this.aiStemsActive ? this.getCurrentTime() : this.audio.currentTime || 0;
    for (const el of [this.instAudio, this.vocalsAudio, ...(has4 ? [this.drumsAudio, this.bassAudio, this.otherAudio] : [])]) {
      try { el.currentTime = syncTime; } catch {}
    }

    this.stemState = 'ready';
    this.aiStemsActive = true;
    this.has4Stems = has4;
    this._applyPitchToBackend();
    audioEngine.setDeckVocalMix(this.id, {
      level: this.vocalLevel,
      solo: this.vocalSolo
    });

    if (this.isPlaying) {
      await Promise.all(this._allStemAudioEls().map((el) => el.play().catch(() => {})));
    }
    audioEngine.setDeckAiBranch(this.id, true, { mode4Stem: this.mode4Stem });
    setTimeout(() => {
      if (this.aiStemsActive && expectedToken === this.loadToken) {
        try { this.audio.pause(); } catch {}
      }
    }, 35);

    this._syncStemUI();
    return true;
  }

  async requestStemSeparation({ want4Stems = false } = {}) {
    if (!this.serverAudioUrl) {
      this.onToast('유튜브 노래 링크 또는 MP3 파일을 먼저 올리면 AI 정밀 분리가 가능합니다.');
      return;
    }
    if (this.stemState === 'separating') return;
    if (this.stemState === 'ready' && (!want4Stems || this.has4Stems)) {
      this.onToast('이미 AI 무손실 분리가 적용되어 있습니다. 보컬 조절 또는 4-STEM 믹서를 열어 보세요!');
      return;
    }

    const reqToken = this.loadToken;
    this.stemState = 'separating';
    this._syncStemUI();
    this.onToast(
      `Deck ${this.id}: Apple Silicon AI로 4-Stem(보컬·드럼·베이스·멜로디) 분리 중입니다...`
    );

    try {
      const res = await fetch('/api/stems', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioUrl: this.serverAudioUrl, want4Stems: true })
      });
      const data = await res.json();
      if (reqToken !== this.loadToken) return;
      if (res.ok && data.ready) {
        await this._activateAiStems(data, reqToken);
        this.onToast(
          `Deck ${this.id} AI 4-Stem 분리 완료! 보컬 조절 및 4-STEM 개별 믹서를 사용할 수 있습니다.`
        );
        return;
      }
      throw new Error(data.error || '분리 실패');
    } catch (err) {
      if (reqToken !== this.loadToken) return;
      this.stemState = this.aiStemsActive ? 'ready' : 'none';
      this._syncStemUI();
      this.onToast(`AI 정밀 분리 실패: ${err.message}`);
    }
  }

  _syncStemUI() {
    if (!this.elStemTriggerBtn) return;
    this.elStemTriggerBtn.classList.toggle('separating', this.stemState === 'separating');
    this.elStemTriggerBtn.classList.toggle('ai-ready', this.stemState === 'ready');

    if (this.stemState === 'ready') {
      this.elStemTriggerBtn.disabled = false;
      this.elStemTriggerBtn.textContent = this.has4Stems ? 'AI 4-STEM ON' : 'AI 무손실 ON';
      if (this.elStem4ToggleBtn) this.elStem4ToggleBtn.hidden = false;
    } else if (this.stemState === 'separating') {
      this.elStemTriggerBtn.disabled = true;
      this.elStemTriggerBtn.textContent = 'AI 분리 중...';
    } else {
      this.elStemTriggerBtn.disabled = !this.serverAudioUrl;
      this.elStemTriggerBtn.textContent = 'AI 정밀 분리';
      if (this.elStem4ToggleBtn) this.elStem4ToggleBtn.hidden = true;
    }
  }

  _syncCompanionVideo(shouldPlay) {
    if (this.mode !== 'youtube-stream' || !this.ytReady || !this.ytPlayer) return;
    try {
      this.ytPlayer.mute();
      if (shouldPlay && this.showVideo) {
        this._syncYouTubePlaybackRate(this.pitchRate * (this.rpm === 45 ? 1.25 : 1.0));
        this.ytPlayer.seekTo(this.getCurrentTime(), true);
        this.ytPlayer.playVideo();
      } else {
        this.ytPlayer.pauseVideo();
      }
    } catch {}
  }

  setEarPan(panMode, { silent = false } = {}) {
    const valid = ['L', 'LR', 'R'].includes(panMode) ? panMode : 'LR';
    audioEngine.setDeckPanMode(this.id, valid);
    this.elEarBtns.forEach((b) => b.classList.toggle('active', b.dataset.pan === valid));
    this.refreshOutputBadge();
    if (this.onEarChange) this.onEarChange(this.id, valid);
    if (!silent) {
      const desc = valid === 'L' ? '왼쪽 이어폰(L)' : valid === 'R' ? '오른쪽 이어폰(R)' : '양쪽 이어폰(L+R)';
      this.onToast(`Deck ${this.id} 출력 → ${desc}`);
    }
  }

  refreshOutputBadge() {
    const devMode = audioEngine.multiDeviceMode;
    if (devMode === 'A-spk-B-ear') {
      this.elEarBadge.textContent = this.id === 'A' ? 'OUT: SPK' : 'OUT: EAR';
    } else if (devMode === 'A-ear-B-spk') {
      this.elEarBadge.textContent = this.id === 'A' ? 'OUT: EAR' : 'OUT: SPK';
    } else if (devMode === 'precue') {
      this.elEarBadge.textContent = this.cueMonitor ? 'SPK+EAR' : 'OUT: SPK';
    } else {
      const valid = audioEngine.getDeckPanMode(this.id);
      const labelMap = { L: 'EAR: L', R: 'EAR: R', LR: 'EAR: L+R' };
      this.elEarBadge.textContent = labelMap[valid] || 'EAR: L+R';
    }
  }

  _bindPlatterScratch() {
    const getAngleDeg = (clientX, clientY) => {
      const rect = this.elPlatter.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      return (Math.atan2(clientY - cy, clientX - cx) * 180) / Math.PI;
    };

    this.elPlatter.addEventListener('pointerdown', (e) => {
      if (this.mode === 'empty' || this.isLoading) return;
      audioEngine.ensureContext();
      this.isScratching = true;
      this.wasPlayingBeforeScratch = this.isPlaying;
      this.lastPointerAngle = getAngleDeg(e.clientX, e.clientY);
      this.elPlatter.setPointerCapture(e.pointerId);

      if (this._usesWebAudio()) {
        this.audio.pause();
        this.instAudio.pause();
        this.vocalsAudio.pause();
      } else if (this.mode === 'youtube-iframe' && this.ytReady && this.ytPlayer) {
        this.ytPlayer.pauseVideo();
      }
    });

    this.elPlatter.addEventListener('pointermove', (e) => {
      if (!this.isScratching) return;
      const curAngle = getAngleDeg(e.clientX, e.clientY);
      let delta = curAngle - this.lastPointerAngle;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      this.lastPointerAngle = curAngle;

      this.angle = (this.angle + delta) % 360;
      this.elRotor.style.transform = `rotate(${this.angle.toFixed(2)}deg)`;

      const timeDelta = (delta / 360) * 1.8;
      const dur = this.getDuration();
      if (dur > 0 && Math.abs(delta) > 0.2) {
        const nextTime = Math.max(0, Math.min(dur - 0.05, this.getCurrentTime() + timeDelta));
        this.seekTo(nextTime);
        if (Math.abs(delta) > 2.2) {
          audioEngine.playScratchGrain(delta / 12, this.id);
        }
      }
    });

    const endScratch = () => {
      if (!this.isScratching) return;
      this.isScratching = false;
      if (this.wasPlayingBeforeScratch) this.play();
    };
    this.elPlatter.addEventListener('pointerup', endScratch);
    this.elPlatter.addEventListener('pointercancel', endScratch);
  }

  async loadYouTubeUrl(
    urlOrId,
    {
      saveToCrate = false,
      presetTitle = null,
      crateItemId = null,
      presetHotCues = null,
      presetMainCue = 0,
      presetBpm = null,
      presetCamelot = null,
      presetMusicalKey = null,
      presetTrimDb = null
    } = {}
  ) {
    const videoId = parseYouTubeId(urlOrId);
    if (!videoId) {
      this.onToast('유효한 유튜브 노래 링크를 입력해 주세요.');
      return false;
    }

    const myToken = ++this.loadToken;
    audioEngine.ensureContext();
    this._ensureAudioStrip();
    this.stopCurrent();
    this._resetTrackFeatures(null, presetBpm, {
      crateItemId,
      presetCamelot,
      presetMusicalKey,
      presetTrimDb
    });

    this.sourceKind = 'youtube';
    this.currentVideoId = videoId;
    this.hotCues = Array.isArray(presetHotCues) && presetHotCues.length === 3 ? [...presetHotCues] : [null, null, null];
    this.mainCue = typeof presetMainCue === 'number' && Number.isFinite(presetMainCue) ? presetMainCue : 0;
    this._renderHotCues();

    if (this.ytReady && this.ytPlayer && this.ytPlayer.cueVideoById) {
      this.ytPlayer.mute();
      this.ytPlayer.cueVideoById(videoId);
    } else {
      this.pendingVideoId = videoId;
    }

    let meta;
    if (presetTitle) {
      const best = await resolveBestYouTubeThumb(videoId);
      meta = {
        title: presetTitle,
        artist: 'YouTube Vinyl',
        thumbnail: best.url,
        isLetterboxed43: best.isLetterboxed43
      };
    } else {
      meta = await fetchYouTubeMeta(videoId);
    }

    if (myToken !== this.loadToken) return false;

    this.trackTitle = meta.title;
    this.currentThumb = meta.thumbnail;
    this._setDeckMetadataUI({
      sourceKind: 'youtube',
      title: meta.title,
      thumbnail: meta.thumbnail,
      cropLetterbox: Boolean(meta.isLetterboxed43)
    });
    this._triggerDiscArrivalMotion();
    this.elLabelWrap.classList.toggle('show-video', this.showVideo);

    if (saveToCrate && this.onCrateAdd) {
      this.onCrateAdd({
        type: 'youtube',
        title: meta.title,
        artist: meta.artist,
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        thumbnail: meta.thumbnail
      });
    }

    this._setLoadingState(true, '유튜브 오디오 추출 중...');
    try {
      const res = await fetch(`/api/yt-audio?v=${encodeURIComponent(videoId)}`);
      const data = await res.json();
      if (myToken !== this.loadToken) return false;

      if (data && data.ready && data.audioUrl) {
        if (this.blobUrl) {
          URL.revokeObjectURL(this.blobUrl);
          this.blobUrl = null;
        }
        this.mode = 'youtube-stream';
        this.serverAudioUrl = data.audioUrl;
        this.stemUrls.full = data.audioUrl;
        this._syncStemUI();

        this.audio.loop = false;
        this.audio.src = data.audioUrl;
        this.audio.load();
        this._setLoadingState(false);
        this._applyPitchToBackend();
        this._applyOutputGains();

        this.rgbWaveform = this._makeProceduralRGB(videoId);
        this._drawWaveform();

        if (data.stems && data.stems.vocalsUrl && data.stems.instUrl) {
          this._activateAiStems(data.stems, myToken).catch(() => {});
        }

        // Fast server-side multi-band BPM analysis (works in ~100ms even for 1-hour YouTube mixes)
        this.analyzeBpm({ force: true, silent: true }).catch(() => {});

        fetch(data.audioUrl)
          .then((r) => {
            const len = parseInt(r.headers.get('content-length') || '0', 10);
            if (len > 26 * 1024 * 1024) return null; // Skip 1GB PCM decode on huge 1-hour mixes
            return r.arrayBuffer();
          })
          .then((buf) => (buf ? audioEngine.analyzeAudioBufferFull(buf, 160) : null))
          .then((analysis) => {
            if (myToken === this.loadToken && analysis) {
              this.rgbWaveform = analysis.rgb;
              this.introSec = analysis.introSec || 0;
              this.outroSec = analysis.outroSec || null;
              if (!this.baseBpm && analysis.bpm) {
                this.baseBpm = analysis.bpm;
                this.originalDetectedBpm = analysis.bpm;
                this.beatOffset = analysis.beatOffset || 0;
                this._updateBpmUI();
                if (this.onBpmChange) this.onBpmChange(this);
              }
              this._drawWaveform();
            }
          })
          .catch(() => {});

        if (this.onTrackChange) this.onTrackChange(this);
        this.onToast(`Deck ${this.id} 유튜브 LP 로드 완료: ${meta.title}`);
        return true;
      }
    } catch {}

    if (myToken !== this.loadToken) return false;

    this.mode = 'youtube-iframe';
    this._setLoadingState(false);
    if (this.ytReady && this.ytPlayer) {
      this.ytPlayer.unMute();
      this._applyOutputGains();
    }
    this.rgbWaveform = this._makeProceduralRGB(videoId);
    this._drawWaveform();
    if (this.onTrackChange) this.onTrackChange(this);
    this.onToast(`Deck ${this.id} 유튜브 기본 모드로 로드됨: ${meta.title}`);
    return true;
  }

  _setLoadingState(loading, msg = '') {
    this.isLoading = loading;
    this.elVfd.classList.toggle('is-loading', loading);
    this.elYtSubmit.disabled = loading;
    if (loading) {
      this.elStateDot.className = 'vfd-state-dot loading';
      this.elStatus.textContent = msg || 'LOADING';
    } else {
      this._syncTransportUI();
    }
  }

  async loadLocalFile(file, { uploadToCrate = false } = {}) {
    const myToken = ++this.loadToken;
    audioEngine.ensureContext();
    this._ensureAudioStrip();
    this.stopCurrent();
    this._setLoadingState(false);
    this._resetTrackFeatures(null, null);

    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
    if (this.coverBlobUrl) {
      URL.revokeObjectURL(this.coverBlobUrl);
      this.coverBlobUrl = null;
    }

    this.blobUrl = URL.createObjectURL(file);
    this.audio.loop = false;
    this.audio.src = this.blobUrl;
    this.audio.load();

    const cleanName = file.name.replace(/\.[^.]+$/, '');
    this.mode = 'mp3';
    this.sourceKind = 'mp3';
    this.trackTitle = cleanName;
    this.hotCues = [null, null, null];
    this.mainCue = 0;
    this._renderHotCues();

    const generatedCover = generateVinylCoverDataUrl(cleanName, this.id);
    this.currentThumb = generatedCover;
    this._setDeckMetadataUI({
      sourceKind: 'mp3',
      title: cleanName,
      thumbnail: generatedCover,
      cropLetterbox: false
    });
    this._triggerDiscArrivalMotion();
    this.elLabelWrap.classList.remove('show-video');

    this._applyPitchToBackend();
    this._applyOutputGains();

    this.isAnalyzingBpm = true;
    this._updateBpmUI();

    file
      .arrayBuffer()
      .then(async (buf) => {
        if (myToken !== this.loadToken) return;
        this.lastLocalArrayBuffer = buf;
        const embeddedCover = extractMp3CoverBlobUrl(buf);
        if (embeddedCover) {
          this.coverBlobUrl = embeddedCover;
          this.currentThumb = embeddedCover;
          this._setDeckMetadataUI({
            sourceKind: 'mp3',
            title: cleanName,
            thumbnail: embeddedCover,
            cropLetterbox: false
          });
          if (this.onTrackChange) this.onTrackChange(this);
        }
        const analysis = await audioEngine.analyzeAudioBufferFull(buf, 160);
        if (myToken === this.loadToken) {
          this.isAnalyzingBpm = false;
          if (analysis) {
            this.rgbWaveform = analysis.rgb;
            this.introSec = analysis.introSec || 0;
            this.outroSec = analysis.outroSec || null;
            if (analysis.bpm) {
              this.baseBpm = analysis.bpm;
              this.originalDetectedBpm = analysis.bpm;
              this.beatOffset = analysis.beatOffset || 0;
              if (this.onBpmChange) this.onBpmChange(this);
            }
            if (analysis.camelot) {
              this.camelotKey = analysis.camelot;
              this.musicalKey = analysis.musicalKey || null;
              this._updateKeyUI();
            }
            if (typeof analysis.trimDb === 'number') {
              this.autoGainDb = analysis.trimDb;
              audioEngine.setDeckAutoGainDb(this.id, this.autoGainDb);
            }
            this._drawWaveform();
          }
          this._updateBpmUI();
        }
      })
      .catch(() => {
        if (myToken === this.loadToken) {
          this.isAnalyzingBpm = false;
          this._updateBpmUI();
        }
      });

    if (this.onTrackChange) this.onTrackChange(this);
    this.onToast(`Deck ${this.id} MP3 로드 완료: ${cleanName}`);

    if (uploadToCrate && this.onCrateAdd) {
      const created = await this.onCrateAdd({ type: 'mp3-upload', file, title: cleanName });
      if (myToken === this.loadToken && created && created.url && !created.ephemeral) {
        this.serverAudioUrl = created.url;
        this.stemUrls.full = created.url;
        this._syncStemUI();
        this._checkCachedStems(created.url, myToken);
      }
    }
  }

  async loadMp3FromUrl(
    url,
    title,
    {
      loop = false,
      blob = null,
      presetBpm = null,
      presetThumb = null,
      crateItemId = null,
      presetHotCues = null,
      presetMainCue = 0,
      presetCamelot = null,
      presetMusicalKey = null,
      presetTrimDb = null
    } = {}
  ) {
    const myToken = ++this.loadToken;
    audioEngine.ensureContext();
    this._ensureAudioStrip();
    this.stopCurrent();
    this._setLoadingState(false);

    const serverUrl = url.startsWith('/tracks/') ? url : null;
    this._resetTrackFeatures(serverUrl, presetBpm, {
      crateItemId,
      presetCamelot,
      presetMusicalKey,
      presetTrimDb
    });
    if (serverUrl) {
      this._checkCachedStems(serverUrl, myToken);
    }

    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
    if (this.coverBlobUrl) {
      URL.revokeObjectURL(this.coverBlobUrl);
      this.coverBlobUrl = null;
    }
    if (blob) this.blobUrl = url;

    this.audio.loop = Boolean(loop);
    this.audio.src = url;
    this.audio.load();

    this.mode = 'mp3';
    this.sourceKind = 'mp3';
    this.trackTitle = title;
    this.hotCues = Array.isArray(presetHotCues) && presetHotCues.length === 3 ? [...presetHotCues] : [null, null, null];
    this.mainCue = typeof presetMainCue === 'number' && Number.isFinite(presetMainCue) ? presetMainCue : 0;
    this._renderHotCues();

    const fallbackCover = presetThumb || generateVinylCoverDataUrl(title, this.id);
    this.currentThumb = fallbackCover;
    this._setDeckMetadataUI({
      sourceKind: 'mp3',
      title,
      thumbnail: fallbackCover,
      cropLetterbox: false
    });
    this._triggerDiscArrivalMotion();
    this.elLabelWrap.classList.remove('show-video');

    this._applyPitchToBackend();
    this._applyOutputGains();
    if (this.onTrackChange) this.onTrackChange(this);

    if (serverUrl && !this.baseBpm) {
      this.analyzeBpm({ force: true, silent: true }).catch(() => {});
    } else if (!this.baseBpm) {
      this.isAnalyzingBpm = true;
      this._updateBpmUI();
    }

    try {
      const buf = blob ? await blob.arrayBuffer() : await (await fetch(url)).arrayBuffer();
      if (myToken !== this.loadToken) return;
      this.lastLocalArrayBuffer = buf;
      if (!presetThumb) {
        const embeddedCover = extractMp3CoverBlobUrl(buf);
        if (embeddedCover) {
          this.coverBlobUrl = embeddedCover;
          this.currentThumb = embeddedCover;
          this._setDeckMetadataUI({
            sourceKind: 'mp3',
            title,
            thumbnail: embeddedCover,
            cropLetterbox: false
          });
          if (this.onTrackChange) this.onTrackChange(this);
        }
      }
      const analysis = await audioEngine.analyzeAudioBufferFull(buf, 160);
      if (myToken === this.loadToken && analysis) {
        this.isAnalyzingBpm = false;
        this.rgbWaveform = analysis.rgb;
        this.introSec = analysis.introSec || 0;
        this.outroSec = analysis.outroSec || null;
        if (!this.baseBpm && analysis.bpm) {
          this.baseBpm = analysis.bpm;
          this.originalDetectedBpm = analysis.bpm;
          this.beatOffset = analysis.beatOffset || 0;
          if (this.onBpmChange) this.onBpmChange(this);
        }
        this._updateBpmUI();
        this._drawWaveform();
      }
    } catch {
      if (myToken === this.loadToken) {
        this.isAnalyzingBpm = false;
        this._updateBpmUI();
      }
      this.rgbWaveform = this._makeProceduralRGB(title);
      this._drawWaveform();
    }
  }

  stopCurrent() {
    this.isPlaying = false;
    for (const el of [this.audio, this.instAudio, this.vocalsAudio, this.drumsAudio, this.bassAudio, this.otherAudio]) {
      try { el.pause(); } catch {}
    }
    if (this.ytReady && this.ytPlayer && this.ytPlayer.pauseVideo) {
      try { this.ytPlayer.pauseVideo(); } catch {}
    }
    this._syncTransportUI();
  }

  play() {
    if (this.isLoading) {
      this.onToast(`Deck ${this.id} 오디오를 불러오는 중입니다. 잠시만 기다려 주세요.`);
      return;
    }
    if (this.mode === 'empty') {
      this.onToast(`Deck ${this.id}에 먼저 유튜브 링크나 MP3 파일을 올려주세요.`);
      return;
    }
    audioEngine.ensureContext();
    if (this._usesWebAudio()) {
      this._ensureAudioStrip();
      this._applyPitchToBackend();
      this._applyOutputGains();
      if (this.aiStemsActive) {
        const primary = this._primaryStemAudio();
        const cur = primary.currentTime || 0;
        const els = this._allStemAudioEls();
        for (const el of els) {
          if (el !== primary && Math.abs((el.currentTime || 0) - cur) > 0.02) {
            try { el.currentTime = cur; } catch {}
          }
        }
        Promise.all(els.map((el) => el.play())).catch((err) => {
          this.onToast(`재생 오류: ${err.message}`);
        });
      } else {
        this.audio.play().catch((err) => {
          this.onToast(`재생 오류: ${err.message}`);
        });
      }
      this.isPlaying = true;
    } else if (this.mode === 'youtube-iframe') {
      if (this.ytReady && this.ytPlayer && this.ytPlayer.playVideo) {
        this.ytPlayer.unMute();
        this._applyOutputGains();
        this.ytPlayer.playVideo();
        this.isPlaying = true;
      }
    }
    if (this.onTrackChange) this.onTrackChange(this);
    this._syncTransportUI();
  }

  pause() {
    this.isPlaying = false;
    if (this._usesWebAudio()) {
      for (const el of [this.audio, this.instAudio, this.vocalsAudio, this.drumsAudio, this.bassAudio, this.otherAudio]) {
        try { el.pause(); } catch {}
      }
    } else if (this.mode === 'youtube-iframe' && this.ytReady && this.ytPlayer) {
      this.ytPlayer.pauseVideo();
    }
    this._syncTransportUI();
  }

  togglePlay() {
    if (this.isPlaying) this.pause();
    else this.play();
  }

  seekTo(seconds) {
    const t = Math.max(0, seconds);
    if (this._usesWebAudio()) {
      if (this.aiStemsActive) {
        const primary = this._primaryStemAudio();
        const dur = Number.isFinite(primary.duration) ? primary.duration : t;
        const clamped = Math.min(dur, t);
        for (const el of this._allStemAudioEls()) {
          try { el.currentTime = clamped; } catch {}
        }
      } else if (Number.isFinite(this.audio.duration)) {
        this.audio.currentTime = Math.min(this.audio.duration, t);
      }
      if (this.mode === 'youtube-stream' && this.showVideo && this.ytReady && this.ytPlayer) {
        try { this.ytPlayer.seekTo(t, true); } catch {}
      }
    } else if (this.mode === 'youtube-iframe' && this.ytReady && this.ytPlayer && this.ytPlayer.seekTo) {
      this.ytPlayer.seekTo(t, true);
    }
  }

  getCurrentTime() {
    if (this._usesWebAudio()) {
      return this.aiStemsActive ? this._primaryStemAudio().currentTime || 0 : this.audio.currentTime || 0;
    }
    if (this.mode === 'youtube-iframe' && this.ytReady && this.ytPlayer && this.ytPlayer.getCurrentTime) {
      return this.ytPlayer.getCurrentTime() || 0;
    }
    return 0;
  }

  getDuration() {
    if (this._usesWebAudio()) {
      if (this.aiStemsActive) {
        const p = this._primaryStemAudio();
        if (Number.isFinite(p.duration)) return p.duration;
      }
      return Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
    }
    if (this.mode === 'youtube-iframe' && this.ytReady && this.ytPlayer && this.ytPlayer.getDuration) {
      return this.ytPlayer.getDuration() || 0;
    }
    return 0;
  }

  triggerMainCue() {
    if (this.mode === 'empty' || this.isLoading) return;
    const cur = this.getCurrentTime();
    if (this.isPlaying) {
      this.seekTo(this.mainCue);
      this.pause();
      this.elCueBtn.classList.add('active');
    } else if (Math.abs(cur - this.mainCue) > 0.35) {
      this.mainCue = cur;
      this.elCueBtn.classList.add('active');
      this.onToast(`Deck ${this.id} CUE 저장: ${formatTime(cur)}`);
      this._renderHotCues();
      this._emitCuesChange();
    } else {
      this.seekTo(this.mainCue);
      this.play();
    }
  }

  triggerHotCue(slot) {
    if (this.mode === 'empty' || this.isLoading) return;
    if (this.hotCues[slot] === null) {
      this.hotCues[slot] = this.getCurrentTime();
      this._renderHotCues();
      this._emitCuesChange();
      this.onToast(
        `Deck ${this.id} 핫큐 ${slot + 1} 저장 (${formatTime(this.hotCues[slot])}) — 다음 로드 시 자동 복원`
      );
    } else {
      this.seekTo(this.hotCues[slot]);
      if (!this.isPlaying) this.play();
    }
  }

  clearHotCue(slot) {
    if (this.hotCues[slot] === null) return;
    this.hotCues[slot] = null;
    if (!this.hotCues.some((t) => t !== null)) {
      this.hotCueDeleteMode = false;
    }
    this._renderHotCues();
    this._emitCuesChange();
    this.onToast(`Deck ${this.id} 핫큐 ${slot + 1} 삭제됨`);
  }

  setRpm(rpm) {
    this.rpm = rpm === 45 ? 45 : 33;
    this.elRpmBtns.forEach((b) =>
      b.classList.toggle('active', parseInt(b.dataset.rpm, 10) === this.rpm)
    );
    this._applyPitchToBackend();
    this._updateBpmUI();
    if (this.onSpeedChange) this.onSpeedChange(this);
  }

  getSpeedRange() {
    return TurntableDeck.SPEED_RANGES[this.speedRangeIdx] || TurntableDeck.SPEED_RANGES[0];
  }

  _applySpeedRangeUI() {
    const range = this.getSpeedRange();
    if (this.elPitchSlider) {
      this.elPitchSlider.min = String(range.min);
      this.elPitchSlider.max = String(range.max);
      this.elPitchSlider.step = String(range.step);
      this.elPitchSlider.value = this.pitchRate.toFixed(3);
    }
    if (this.elSpeedRangeBtn) {
      this.elSpeedRangeBtn.textContent = range.label;
      this.elSpeedRangeBtn.classList.toggle('wide-max', range.id === 'max');
    }
    if (this.elPitchScale) {
      this.elPitchScale.innerHTML = '';
      for (const tick of range.ticks) {
        const span = document.createElement('span');
        span.textContent = tick.text;
        if (tick.zero) span.className = 'zero';
        this.elPitchScale.appendChild(span);
      }
    }
  }

  setSpeedRange(idx, { silent = false } = {}) {
    const count = TurntableDeck.SPEED_RANGES.length;
    this.speedRangeIdx = ((idx % count) + count) % count;
    const range = this.getSpeedRange();
    const clamped = Math.max(range.min, Math.min(range.max, this.pitchRate));
    this._applySpeedRangeUI();
    this.setPitch(clamped);
    if (!silent) {
      this.onToast(`Deck ${this.id} 속도 범위: ${range.label} (${range.desc})`);
    }
  }

  cycleSpeedRange() {
    this.setSpeedRange(this.speedRangeIdx + 1);
  }

  nudgeSpeed(direction) {
    if (!direction) return;
    const range = this.getSpeedRange();
    const next = Math.max(
      0.5,
      Math.min(2.0, Math.round((this.pitchRate + direction * range.nudge) * 1000) / 1000)
    );
    this.setPitch(next);
  }

  setPitch(rate, { fromSync = false } = {}) {
    let clamped = Number.isFinite(rate) ? Math.max(0.5, Math.min(2.0, rate)) : 1.0;
    let range = this.getSpeedRange();

    if (clamped < range.min || clamped > range.max) {
      const targetIdx = clamped > 1.5 ? 1 : 0;
      if (targetIdx !== this.speedRangeIdx) {
        this.speedRangeIdx = targetIdx;
        range = this.getSpeedRange();
        this._applySpeedRangeUI();
      }
    }

    if (Math.abs(clamped - 1.0) < range.snap) clamped = 1.0;
    this.pitchRate = clamped;

    if (this.elPitchSlider) {
      this.elPitchSlider.value = clamped.toFixed(3);
    }

    const isNormal = Math.abs(clamped - 1.0) < 0.004;
    const pct = (clamped - 1) * 100;
    const sign = pct >= 0 ? '+' : '';

    if (this.elPitchReadout) {
      this.elPitchReadout.textContent =
        range.id === 'fine' ? `${sign}${pct.toFixed(1)}%` : `${clamped.toFixed(2)}x`;
      this.elPitchReadout.classList.toggle('modified', !isNormal);
    }
    if (this.elSpeedReset) {
      this.elSpeedReset.textContent = `${clamped.toFixed(2)}x`;
      this.elSpeedReset.classList.toggle('modified', !isNormal);
    }
    if (this.elPitchReset) {
      this.elPitchReset.classList.toggle('active', isNormal);
    }

    this._applyPitchToBackend();
    this._updateBpmUI();
    if (!fromSync && this.onSpeedChange) this.onSpeedChange(this);
  }

  _syncYouTubePlaybackRate(effectiveRate) {
    if (!this.ytReady || !this.ytPlayer || !this.ytPlayer.setPlaybackRate) return;
    try {
      const rates = this.ytPlayer.getAvailablePlaybackRates
        ? this.ytPlayer.getAvailablePlaybackRates()
        : [0.5, 0.75, 1, 1.25, 1.5, 2];
      if (rates && rates.length) {
        let best = rates[0];
        for (const r of rates) {
          if (Math.abs(r - effectiveRate) < Math.abs(best - effectiveRate)) best = r;
        }
        this.ytPlayer.setPlaybackRate(best);
      }
    } catch {}
  }

  _applyPitchToBackend() {
    const effectiveRate = this.pitchRate * (this.rpm === 45 ? 1.25 : 1.0);
    if (this._usesWebAudio()) {
      const clampedRate = Math.max(0.5, Math.min(2.0, effectiveRate));
      for (const el of [this.audio, this.instAudio, this.vocalsAudio, this.drumsAudio, this.bassAudio, this.otherAudio]) {
        el.preservesPitch = Boolean(this.keyLock);
        if ('webkitPreservesPitch' in el) {
          el.webkitPreservesPitch = Boolean(this.keyLock);
        }
        el.playbackRate = clampedRate;
      }
      if (this.mode === 'youtube-stream' && this.showVideo) {
        this._syncYouTubePlaybackRate(clampedRate);
      }
    } else if (this.mode === 'youtube-iframe') {
      this._syncYouTubePlaybackRate(effectiveRate);
    }
  }

  setChannelVolume(vol) {
    this.channelVol = Math.max(0, Math.min(1, vol));
    this._applyOutputGains();
  }

  setCrossGain(gain) {
    this.crossGain = Math.max(0, Math.min(1, gain));
    this._applyOutputGains();
  }

  setFadeEnvelope(
    env,
    bassCutDb = 0,
    { midCutDb = 0, highCutDb = 0, filter = 0, vocalScale = 1.0, stemScale = null } = {}
  ) {
    this.fadeEnv = Math.max(0, Math.min(1, env));
    this.autoBassCutDb = bassCutDb;
    this.autoMidCutDb = midCutDb;
    this.autoHighCutDb = highCutDb;
    this.autoFilter = filter;
    this._pushEq();

    // Non-destructive Auto Vocal Clash Ducking (never mutates user vocalLevel slider)
    const nextVoc = Math.max(0, Math.min(1, Number.isFinite(vocalScale) ? vocalScale : 1.0));
    if (Math.abs(nextVoc - this.autoVocalScale) > 0.015) {
      this.autoVocalScale = nextVoc;
      if (!this.mode4Stem) {
        audioEngine.setDeckVocalMix(this.id, {
          level: this.vocalLevel * this.autoVocalScale,
          solo: this.vocalSolo
        });
      }
    }

    // Optional 4-Stem Auto Transition Scaling (Drums first -> Bass swap -> Vocals in)
    if (stemScale && this.has4Stems && this.aiStemsActive) {
      if (!this.mode4Stem) this._enable4StemMode(true);
      this.autoStemScale = stemScale;
      const effective = {};
      for (const k of ['vocals', 'drums', 'bass', 'other']) {
        const userLvl = this.stem4Muted[k] ? 0 : this.stem4Levels[k];
        const mul = typeof stemScale[k] === 'number' ? stemScale[k] : 1;
        effective[k] = userLvl * mul;
      }
      audioEngine.setDeck4StemLevels(this.id, effective);
    } else if (this.autoStemScale) {
      this.autoStemScale = null;
      if (this.mode4Stem) this._apply4StemMix();
    }

    this._applyOutputGains();
  }

  setEqColor(color) {
    this.eqColor = { sub: 0, vocal: 0, air: 0, trim: 0, ...(color || {}) };
    this._pushEq();
  }

  _pushEq() {
    const autoMid = this.autoMidCutDb || 0;
    const autoHigh = this.autoHighCutDb || 0;
    const autoFilter = this.autoFilter || 0;
    const filter =
      Math.abs(autoFilter) > 0.02
        ? Math.max(-1, Math.min(1, this.eq.filter + autoFilter))
        : this.eq.filter;
    audioEngine.updateDeckEQ(this.id, {
      low: Math.max(-30, Math.min(15, this.eq.low + this.autoBassCutDb)),
      mid: Math.max(-24, Math.min(15, this.eq.mid + autoMid)),
      high: Math.max(-30, Math.min(15, this.eq.high + autoHigh)),
      filter,
      color: this.eqColor || null
    });
  }

  setEQ(partial) {
    Object.assign(this.eq, partial);
    this._pushEq();
    this._applyOutputGains();
  }

  _applyOutputGains() {
    const combined = this.channelVol * this.crossGain * this.fadeEnv;
    const devMode = audioEngine.multiDeviceMode;

    let speakerGain = combined;
    let earphoneGain = 0;

    if (devMode === 'A-spk-B-ear') {
      speakerGain = this.id === 'A' ? combined : 0;
      earphoneGain = this.id === 'B' ? combined : 0;
    } else if (devMode === 'A-ear-B-spk') {
      speakerGain = this.id === 'B' ? combined : 0;
      earphoneGain = this.id === 'A' ? combined : 0;
    } else if (devMode === 'precue') {
      speakerGain = combined;
      earphoneGain = this.cueMonitor ? this.channelVol : 0;
    }

    audioEngine.setDeckBusGains(this.id, {
      speakerGain,
      earphoneGain,
      recordGain: combined
    });

    if (this.mode === 'youtube-iframe' && this.ytReady && this.ytPlayer && this.ytPlayer.setVolume) {
      const avgEqDb = (this.eq.low + this.eq.mid + this.eq.high) / 3;
      const eqFactor = avgEqDb < 0 ? Math.max(0.15, 1 + avgEqDb / 18) : 1 + avgEqDb / 45;
      const fltFactor = 1 - Math.abs(this.eq.filter) * 0.45;
      const ytVol = Math.round(
        Math.max(0, Math.min(100, combined * audioEngine.masterVolume * eqFactor * fltFactor * 100))
      );
      this.ytPlayer.setVolume(ytVol);
    }
  }

  _setDeckMetadataUI({ sourceKind, title, thumbnail, cropLetterbox = false }) {
    this.elModeTag.textContent = sourceKind === 'youtube' ? 'YOUTUBE' : 'MP3 LP';
    this.elModeTag.className = `deck-mode-tag ${sourceKind === 'youtube' ? 'youtube' : 'mp3'}`;
    this.elTitle.textContent = title;

    if (thumbnail) {
      this.elArtwork.style.backgroundImage = `url("${thumbnail}")`;
      this.elArtwork.classList.add('has-thumb');
      this.elArtwork.classList.toggle('crop-letterbox', Boolean(cropLetterbox));
    } else {
      this.elArtwork.style.backgroundImage = '';
      this.elArtwork.classList.remove('has-thumb', 'crop-letterbox');
    }
  }

  _syncTransportUI() {
    if (this.isLoading) return;
    this.elPlayBtn.classList.toggle('playing', this.isPlaying);
    this.elDeck.classList.toggle('is-playing', this.isPlaying);
    if (this.mode === 'empty') {
      this.elStateDot.className = 'vfd-state-dot';
      this.elStatus.textContent = 'STANDBY';
    } else if (this.isPlaying) {
      this.elStateDot.className = 'vfd-state-dot spinning';
      this.elStatus.textContent = 'SPINNING';
    } else {
      this.elStateDot.className = 'vfd-state-dot';
      this.elStatus.textContent = 'PAUSED';
    }
  }

  _renderHotCues() {
    const dur = this.getDuration();
    const hasAny = this.hotCues.some((t) => t !== null);
    if (!hasAny) this.hotCueDeleteMode = false;

    this.elHotCueBtns.forEach((btn, idx) => {
      const stored = this.hotCues[idx] !== null;
      btn.classList.toggle('stored', stored);
      btn.classList.toggle('delete-armed', stored && this.hotCueDeleteMode);
    });

    if (this.elHotCueDelBtn) {
      this.elHotCueDelBtn.disabled = !hasAny;
      this.elHotCueDelBtn.classList.toggle('active', hasAny && this.hotCueDeleteMode);
    }

    this.elCueMarkers.innerHTML = '';
    if (dur > 0) {
      if (this.mainCue > 0.1) {
        const pin = document.createElement('div');
        pin.className = 'cue-pin';
        pin.dataset.label = 'C';
        pin.style.left = `${(this.mainCue / dur) * 100}%`;
        this.elCueMarkers.appendChild(pin);
      }
      this.hotCues.forEach((t, idx) => {
        if (t !== null && t <= dur) {
          const pin = document.createElement('div');
          pin.className = 'cue-pin';
          pin.dataset.label = String(idx + 1);
          pin.style.left = `${(t / dur) * 100}%`;
          this.elCueMarkers.appendChild(pin);
        }
      });
    }
  }

  _makeProceduralRGB(seedStr, bars = 160) {
    let h = 2166136261;
    for (let i = 0; i < seedStr.length; i++) {
      h ^= seedStr.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const peaks = new Float32Array(bars);
    const low = new Float32Array(bars);
    const mid = new Float32Array(bars);
    const high = new Float32Array(bars);

    for (let i = 0; i < bars; i++) {
      h ^= i * 374761393;
      h = Math.imul(h, 668265263);
      const r1 = ((h >>> 0) % 1000) / 1000;
      const r2 = (((h >>> 8) >>> 0) % 1000) / 1000;
      const r3 = (((h >>> 16) >>> 0) % 1000) / 1000;
      const env = Math.sin((i / bars) * Math.PI) * 0.45 + 0.5;
      peaks[i] = Math.max(0.14, Math.min(1, r1 * env + 0.18));
      low[i] = i % 2 === 0 ? Math.min(1, r1 * 0.9 + 0.25) : r1 * 0.45;
      mid[i] = r2 * 0.8 + 0.15;
      high[i] = r3 * 0.7;
    }
    return { peaks, low, mid, high };
  }

  _drawIdleWaveform() {
    const ctx = this.elWaveCanvas.getContext('2d');
    const { width, height } = this.elWaveCanvas;
    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = 'rgba(92, 200, 255, 0.24)';
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();
  }

  // 3-Color Club RGB Frequency Overview Waveform (Kick=Coral Red, Vocal=Mint, HiHat=Cyan)
  _drawWaveform() {
    if (!this.rgbWaveform) return;
    const ctx = this.elWaveCanvas.getContext('2d');
    const { width, height } = this.elWaveCanvas;
    ctx.clearRect(0, 0, width, height);

    const { peaks, low, mid, high } = this.rgbWaveform;
    const bars = peaks.length;
    const barW = width / bars;
    const centerY = height / 2;

    for (let i = 0; i < bars; i++) {
      const totalAmp = peaks[i] * (height * 0.46);
      const l = low[i];
      const m = mid[i];
      const hi = high[i];

      const r = Math.min(255, Math.round(248 * l + 75 * m + 40 * hi));
      const g = Math.min(255, Math.round(78 * l + 225 * m + 205 * hi));
      const b = Math.min(255, Math.round(58 * l + 130 * m + 252 * hi));

      ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
      ctx.fillRect(i * barW + 0.4, centerY - totalAmp, Math.max(1.2, barW - 0.9), totalAmp * 2);
    }
  }

  // Enforce Beat Loop seamlessly + update Platter, Tonearm & VU meters
  updateFrame(dt, nowSec, renderVisuals = true) {
    const cur = this.getCurrentTime();
    const dur = this.getDuration();

    // Seamless Beat Loop Enforcement (always runs even if tab is backgrounded)
    if (this.isPlaying && this.loopBeats > 0 && this.loopEnd > this.loopStart + 0.08) {
      if (cur >= this.loopEnd) {
        this.seekTo(this.loopStart);
      }
    }

    // Keep all active AI Stem players tightly phase-aligned during playback
    if (this.aiStemsActive && this.isPlaying && !this.isScratching && nowSec - this._lastStemSyncSec > 0.4) {
      this._lastStemSyncSec = nowSec;
      const primary = this._primaryStemAudio();
      for (const el of this._allStemAudioEls()) {
        if (el === primary) continue;
        const drift = Math.abs((el.currentTime || 0) - cur);
        if (drift > 0.032) {
          try { el.currentTime = cur; } catch {}
        }
        if (el.paused) {
          el.play().catch(() => {});
        }
      }
    }

    if (!renderVisuals) return;

    const reduceMotion =
      window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (!this.isScratching && !reduceMotion) {
      const baseDegPerSec = this.rpm === 45 ? 270 : 200;
      const targetVel = this.isPlaying ? baseDegPerSec * this.pitchRate : 0;
      const accel = this.isPlaying ? 9.5 : 4.2;
      this.angularVel += (targetVel - this.angularVel) * Math.min(1, dt * accel);

      if (Math.abs(this.angularVel) > 0.08) {
        this.angle = (this.angle + this.angularVel * dt) % 360;
        this.elRotor.style.transform = `rotate(${this.angle.toFixed(2)}deg)`;
      }
    }

    const ratio = dur > 0 ? Math.min(1, Math.max(0, cur / dur)) : 0;

    this.elElapsed.textContent = formatTime(cur);
    this.elDuration.textContent = formatTime(dur);
    this.elRemain.textContent = formatRemain(Math.max(0, dur - cur));
    this.elProgress.style.width = `${(ratio * 100).toFixed(2)}%`;
    this.elPlayhead.style.left = `${(ratio * 100).toFixed(2)}%`;

    if (this.loopBeats > 0 && dur > 0 && this.elLoopRegion && this.elLoopRegion.hidden) {
      this._renderLoopUI();
    }

    let armAngle = 0;
    if (this.mode !== 'empty' && !this.isLoading && (this.isPlaying || cur > 0.15)) {
      armAngle = 19 + ratio * 22;
    }
    this.elTonearm.style.setProperty('--arm-angle', `${armAngle.toFixed(2)}deg`);

    let level = 0;
    if (this.isPlaying || this.isScratching) {
      if (this._usesWebAudio()) {
        level = audioEngine.getDeckLevel(this.id) * audioEngine.masterVolume;
      } else if (this.mode === 'youtube-iframe') {
        const pulse =
          0.56 +
          0.22 * Math.sin(nowSec * 9.8 * this.pitchRate) +
          0.14 * Math.sin(nowSec * 4.9 + (this.id === 'A' ? 0 : 1.7)) +
          0.08 * Math.random();
        level = pulse * this.channelVol * this.crossGain * audioEngine.masterVolume;
      }
    }
    level = Math.max(0, Math.min(1.08, level));

    const needleDeg = -40 + level * 76;
    this.elVuNeedle.style.transform = `rotate(${needleDeg.toFixed(1)}deg)`;
    this.elVuPeak.classList.toggle('hot', level > 0.86);

    const litCount = Math.round(level * 10);
    const totalSegs = this.elLedSegs.length;
    for (let i = 0; i < totalSegs; i++) {
      const segIdxFromBottom = totalSegs - 1 - i;
      this.elLedSegs[i].classList.toggle('on', segIdxFromBottom < litCount);
    }
  }
}
