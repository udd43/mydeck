import SignalsmithStretch from './vendor/SignalsmithStretch.mjs';
import { analyzeMonoPcmFull } from './shared/audioAnalysis.mjs';

class AudioEngine {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.masterLimiter = null;
    this.recordLimiter = null;
    this.reverbConvolver = null;
    this.masterVolume = 0.9;
    this.autoGainEnabled = true;

    // Secondary Output Bus for Earphones / Headphones Device
    this.earphoneDest = null;
    this.earphoneMasterGain = null;
    this.earphoneAudioEl = null;

    // Dedicated Post-Fader Master Mix Recording Bus (Never records private Pre-Cue!)
    this.recordGain = null;
    this.recordDest = null;
    this.mediaRecorder = null;
    this.recordedChunks = [];
    this.isRecording = false;
    this.recordStartTime = 0;

    // 'off' | 'A-spk-B-ear' | 'A-ear-B-spk' | 'precue'
    this.multiDeviceMode = 'off';
    this.speakerDeviceId = 'default';
    this.earphoneDeviceId = '';

    this.crackleGain = null;
    this.crackleRecGain = null;
    this.crackleSource = null;
    this.crackleEnabled = false;
    this.crackleLevel = 0.3;

    this.deckPanModes = { A: 'L', B: 'R' };
    this.channels = {};
  }

  supportsMultiDeviceOutput() {
    const hasAudioElSink = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
    return Boolean(hasAudioElSink && navigator.mediaDevices && navigator.mediaDevices.enumerateDevices);
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      if (this.ctx.destination.maxChannelCount >= 2) {
        this.ctx.destination.channelCount = 2;
        this.ctx.destination.channelCountMode = 'explicit';
        this.ctx.destination.channelInterpretation = 'speakers';
      }

      // 1. Speaker Master Bus + Transparent Brickwall Safety Limiter (prevents EQ/2-deck clipping)
      this.masterGain = this.ctx.createGain();
      this.masterGain.channelCount = 2;
      this.masterGain.channelCountMode = 'explicit';
      this.masterGain.channelInterpretation = 'speakers';
      this.masterGain.gain.value = this.masterVolume;

      this.masterLimiter = this.ctx.createDynamicsCompressor();
      this.masterLimiter.threshold.value = -1.5;
      this.masterLimiter.knee.value = 3;
      this.masterLimiter.ratio.value = 20;
      this.masterLimiter.attack.value = 0.002;
      this.masterLimiter.release.value = 0.09;

      this.masterGain.connect(this.masterLimiter);
      this.masterLimiter.connect(this.ctx.destination);

      // 2. Earphone Secondary Device Bus
      this.earphoneDest = this.ctx.createMediaStreamDestination();
      this.earphoneMasterGain = this.ctx.createGain();
      this.earphoneMasterGain.channelCount = 2;
      this.earphoneMasterGain.channelCountMode = 'explicit';
      this.earphoneMasterGain.channelInterpretation = 'speakers';
      this.earphoneMasterGain.gain.value = this.masterVolume;
      this.earphoneMasterGain.connect(this.earphoneDest);

      this.earphoneAudioEl = new Audio();
      this.earphoneAudioEl.autoplay = true;
      this.earphoneAudioEl.playsInline = true;
      this.earphoneAudioEl.srcObject = this.earphoneDest.stream;

      // 3. Stereo Mixset Recorder Bus + Safety Limiter (Never records private Pre-Cue!)
      this.recordDest = this.ctx.createMediaStreamDestination();
      this.recordGain = this.ctx.createGain();
      this.recordGain.channelCount = 2;
      this.recordGain.channelCountMode = 'explicit';
      this.recordGain.channelInterpretation = 'speakers';
      this.recordGain.gain.value = this.masterVolume;

      this.recordLimiter = this.ctx.createDynamicsCompressor();
      this.recordLimiter.threshold.value = -1.5;
      this.recordLimiter.knee.value = 3;
      this.recordLimiter.ratio.value = 20;
      this.recordLimiter.attack.value = 0.002;
      this.recordLimiter.release.value = 0.09;

      this.recordGain.connect(this.recordLimiter);
      this.recordLimiter.connect(this.recordDest);

      // Shared warm club hall stereo reverb IR for Wash-Out transitions
      this.reverbConvolver = this._createClubReverbNode(this.ctx);

      this._initCrackleGenerator();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    if (this.earphoneAudioEl && this.multiDeviceMode !== 'off' && this.earphoneAudioEl.paused) {
      this.earphoneAudioEl.play().catch(() => {});
    }
    return this.ctx;
  }

  async unlockAndListOutputDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    let devices = await navigator.mediaDevices.enumerateDevices();
    let outputs = devices.filter((d) => d.kind === 'audiooutput');
    const needsUnlock = outputs.length <= 1 || outputs.every((d) => !d.label);
    if (needsUnlock && navigator.mediaDevices.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
        devices = await navigator.mediaDevices.enumerateDevices();
        outputs = devices.filter((d) => d.kind === 'audiooutput');
      } catch {}
    }
    return outputs;
  }

  async setSpeakerDevice(deviceId) {
    this.ensureContext();
    this.speakerDeviceId = deviceId || 'default';
    if (typeof this.ctx.setSinkId === 'function') {
      const sinkArg = this.speakerDeviceId === 'default' ? '' : this.speakerDeviceId;
      await this.ctx.setSinkId(sinkArg);
    }
  }

  async setEarphoneDevice(deviceId) {
    this.ensureContext();
    this.earphoneDeviceId = deviceId || 'default';
    if (this.earphoneAudioEl && typeof this.earphoneAudioEl.setSinkId === 'function') {
      const sinkArg = this.earphoneDeviceId === 'default' ? '' : this.earphoneDeviceId;
      await this.earphoneAudioEl.setSinkId(sinkArg);
      await this.earphoneAudioEl.play().catch(() => {});
    }
  }

  setMultiDeviceMode(mode) {
    this.ensureContext();
    this.multiDeviceMode = mode || 'off';
    if (this.multiDeviceMode !== 'off' && this.earphoneAudioEl) {
      this.earphoneAudioEl.play().catch(() => {});
    }
    Object.values(this.channels).forEach((strip) => this._applyPanMatrix(strip, false));
  }

  setMasterVolume(val) {
    this.masterVolume = Math.max(0, Math.min(1.3, val));
    if (this.ctx) {
      const now = this.ctx.currentTime;
      if (this.masterGain) this.masterGain.gain.setTargetAtTime(this.masterVolume, now, 0.02);
      if (this.earphoneMasterGain) this.earphoneMasterGain.gain.setTargetAtTime(this.masterVolume, now, 0.02);
      if (this.recordGain) this.recordGain.gain.setTargetAtTime(this.masterVolume, now, 0.02);
    }
  }

  _createClubReverbNode(ctx) {
    const sr = ctx.sampleRate || 44100;
    const len = Math.floor(sr * 2.1);
    const ir = ctx.createBuffer(2, len, sr);
    for (let ch = 0; ch < 2; ch++) {
      const data = ir.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const decay = Math.pow(1 - i / len, 2.7);
        const white = Math.random() * 2 - 1;
        lp += 0.24 * (white - lp); // warm damped club tail
        data[i] = lp * decay * 0.65;
      }
    }
    const conv = ctx.createConvolver();
    conv.buffer = ir;
    return conv;
  }

  setAutoGainEnabled(enabled) {
    this.autoGainEnabled = Boolean(enabled);
    Object.keys(this.channels).forEach((id) => {
      const strip = this.channels[id];
      this.setDeckAutoGainDb(id, strip.autoGainDb || 0);
    });
  }

  setDeckAutoGainDb(deckId, trimDb = 0) {
    const strip = this.channels[deckId];
    if (!strip || !this.ctx || !strip.autoGainNode) return;
    strip.autoGainDb = Number.isFinite(trimDb) ? Math.max(-9, Math.min(9, trimDb)) : 0;
    const appliedDb = this.autoGainEnabled ? strip.autoGainDb : 0;
    const lin = Math.pow(10, appliedDb / 20);
    strip.autoGainNode.gain.setTargetAtTime(lin, this.ctx.currentTime, 0.08);
  }

  setDeckFxSend(deckId, { echo = 0, echoTimeSec = 0.25, reverb = 0 } = {}) {
    const strip = this.channels[deckId];
    if (!strip || !this.ctx) return;
    const now = this.ctx.currentTime;
    const e = Math.max(0, Math.min(1, echo));
    const r = Math.max(0, Math.min(1, reverb));
    if (strip.echoDelay && Number.isFinite(echoTimeSec)) {
      strip.echoDelay.delayTime.setTargetAtTime(Math.max(0.08, Math.min(0.95, echoTimeSec)), now, 0.04);
    }
    if (strip.echoSendGain) {
      strip.echoSendGain.gain.setTargetAtTime(e * 0.72, now, 0.03);
    }
    if (strip.echoFeedbackGain) {
      strip.echoFeedbackGain.gain.setTargetAtTime(e > 0.02 ? 0.56 : 0.35, now, 0.06);
    }
    if (strip.reverbSendGain) {
      strip.reverbSendGain.gain.setTargetAtTime(r * 0.78, now, 0.04);
    }
  }

  getLimiterReductionDb() {
    if (!this.masterLimiter || typeof this.masterLimiter.reduction !== 'number') return 0;
    return this.masterLimiter.reduction;
  }

  createDeckStrip(deckId, audioEl, instAudioEl = null, vocalsAudioEl = null, extraStems = null) {
    const ctx = this.ensureContext();
    if (this.channels[deckId]) {
      return this.channels[deckId];
    }

    const source = ctx.createMediaElementSource(audioEl);

    // 1. Real-Time Zero-Latency Mid/Side Bass-Protected Vocal Reducer / Remover
    const stereoInput = ctx.createGain();
    stereoInput.channelCount = 2;
    stereoInput.channelCountMode = 'explicit';
    stereoInput.channelInterpretation = 'speakers';

    const vocalSplitter = ctx.createChannelSplitter(2);
    const lToMid = ctx.createGain();
    lToMid.gain.value = 0.5;
    const rToMid = ctx.createGain();
    rToMid.gain.value = 0.5;
    const midSum = ctx.createGain();

    const lToSide = ctx.createGain();
    lToSide.gain.value = 0.5;
    const rToSide = ctx.createGain();
    rToSide.gain.value = -0.5;
    const sideDiff = ctx.createGain();

    const midDirectGain = ctx.createGain();
    midDirectGain.gain.value = 1.0;

    // Preserve center kick & bass (< 195Hz) during vocal reduction/removal
    const midBassLP = ctx.createBiquadFilter();
    midBassLP.type = 'lowpass';
    midBassLP.frequency.value = 195;
    midBassLP.Q.value = 0.707;
    const midBassKeepGain = ctx.createGain();
    midBassKeepGain.gain.value = 0.0;

    // Preserve center hi-hat / air (> 7800Hz) during vocal reduction/removal
    const midAirHP = ctx.createBiquadFilter();
    midAirHP.type = 'highpass';
    midAirHP.frequency.value = 7800;
    midAirHP.Q.value = 0.707;
    const midAirKeepGain = ctx.createGain();
    midAirKeepGain.gain.value = 0.0;

    // Center vocal band isolator (210Hz ~ 5200Hz) for instant Vocal Solo before AI finishes
    const midSoloHP = ctx.createBiquadFilter();
    midSoloHP.type = 'highpass';
    midSoloHP.frequency.value = 210;
    midSoloHP.Q.value = 0.707;
    const midSoloLP = ctx.createBiquadFilter();
    midSoloLP.type = 'lowpass';
    midSoloLP.frequency.value = 5200;
    midSoloLP.Q.value = 0.707;
    const midSoloGain = ctx.createGain();
    midSoloGain.gain.value = 0.0;

    const midOut = ctx.createGain();
    const sideKeepGain = ctx.createGain();
    sideKeepGain.gain.value = 1.0;
    const sideOut = ctx.createGain();
    const sideInvGain = ctx.createGain();
    sideInvGain.gain.value = -1.0;

    const vocalMerger = ctx.createChannelMerger(2);
    const dspBranchGain = ctx.createGain();
    dspBranchGain.gain.value = 1.0;

    // 2. Lossless AI Dual-Stem & 4-Stem Branch (Demucs Vocals / Drums / Bass / Other)
    const aiInstGain = ctx.createGain();
    aiInstGain.gain.value = 1.0;
    const aiVocalsGain = ctx.createGain();
    aiVocalsGain.gain.value = 1.0;
    const aiDrumsGain = ctx.createGain();
    aiDrumsGain.gain.value = 1.0;
    const aiBassGain = ctx.createGain();
    aiBassGain.gain.value = 1.0;
    const aiOtherGain = ctx.createGain();
    aiOtherGain.gain.value = 1.0;
    const aiBranchGain = ctx.createGain();
    aiBranchGain.gain.value = 0.0;

    const preEqBus = ctx.createGain();
    const autoGainNode = ctx.createGain();
    autoGainNode.gain.value = 1.0;

    const lowEQ = ctx.createBiquadFilter();
    lowEQ.type = 'lowshelf';
    lowEQ.frequency.value = 250;
    lowEQ.gain.value = 0;

    const midEQ = ctx.createBiquadFilter();
    midEQ.type = 'peaking';
    midEQ.frequency.value = 1100;
    midEQ.Q.value = 0.85;
    midEQ.gain.value = 0;

    const highEQ = ctx.createBiquadFilter();
    highEQ.type = 'highshelf';
    highEQ.frequency.value = 4200;
    highEQ.gain.value = 0;

    const djFilter = ctx.createBiquadFilter();
    djFilter.type = 'lowpass';
    djFilter.frequency.value = 20000;
    djFilter.Q.value = 0.9;

    // Sound-preset color stage (sub-bass punch / vocal presence / air) + make-up trim
    const subEQ = ctx.createBiquadFilter();
    subEQ.type = 'peaking';
    subEQ.frequency.value = 62;
    subEQ.Q.value = 1.1;
    subEQ.gain.value = 0;

    const vocalEQ = ctx.createBiquadFilter();
    vocalEQ.type = 'peaking';
    vocalEQ.frequency.value = 2800;
    vocalEQ.Q.value = 0.9;
    vocalEQ.gain.value = 0;

    const airEQ = ctx.createBiquadFilter();
    airEQ.type = 'highshelf';
    airEQ.frequency.value = 10000;
    airEQ.gain.value = 0;

    const presetTrim = ctx.createGain();
    presetTrim.gain.value = 1.0;

    // Post-DSP router (allows seamless Signalsmith WASM semitone pitch shift insertion)
    const dryBypassGain = ctx.createGain();
    dryBypassGain.gain.value = 1;
    const wetStretchGain = ctx.createGain();
    wetStretchGain.gain.value = 0;
    const postPitchBus = ctx.createGain();

    const speakerSendGain = ctx.createGain();
    speakerSendGain.channelCount = 2;
    speakerSendGain.channelCountMode = 'explicit';
    speakerSendGain.channelInterpretation = 'speakers';
    speakerSendGain.gain.value = 0.9;

    const earphoneSendGain = ctx.createGain();
    earphoneSendGain.channelCount = 2;
    earphoneSendGain.channelCountMode = 'explicit';
    earphoneSendGain.channelInterpretation = 'speakers';
    earphoneSendGain.gain.value = 0;

    const recSendGain = ctx.createGain();
    recSendGain.channelCount = 2;
    recSendGain.channelCountMode = 'explicit';
    recSendGain.channelInterpretation = 'speakers';
    recSendGain.gain.value = 0.9;

    const meterGain = ctx.createGain();
    meterGain.gain.value = 0.9;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.78;

    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);

    const gainLL = ctx.createGain();
    const gainRL = ctx.createGain();
    const gainLR = ctx.createGain();
    const gainRR = ctx.createGain();

    // Wire DSP Vocal Reducer / Remover
    source.connect(stereoInput);
    stereoInput.connect(vocalSplitter);

    vocalSplitter.connect(lToMid, 0);
    vocalSplitter.connect(rToMid, 1);
    lToMid.connect(midSum);
    rToMid.connect(midSum);

    vocalSplitter.connect(lToSide, 0);
    vocalSplitter.connect(rToSide, 1);
    lToSide.connect(sideDiff);
    rToSide.connect(sideDiff);

    midSum.connect(midDirectGain);
    midDirectGain.connect(midOut);

    midSum.connect(midBassLP);
    midBassLP.connect(midBassKeepGain);
    midBassKeepGain.connect(midOut);

    midSum.connect(midAirHP);
    midAirHP.connect(midAirKeepGain);
    midAirKeepGain.connect(midOut);

    midSum.connect(midSoloHP);
    midSoloHP.connect(midSoloLP);
    midSoloLP.connect(midSoloGain);
    midSoloGain.connect(midOut);

    sideDiff.connect(sideKeepGain);
    sideKeepGain.connect(sideOut);
    sideOut.connect(sideInvGain);

    midOut.connect(vocalMerger, 0, 0);
    midOut.connect(vocalMerger, 0, 1);
    sideOut.connect(vocalMerger, 0, 0);
    sideInvGain.connect(vocalMerger, 0, 1);

    vocalMerger.connect(dspBranchGain);
    dspBranchGain.connect(preEqBus);

    // Wire AI Dual-Stem & 4-Stem Branches
    let instSource = null;
    let vocalsSource = null;
    let drumsSource = null;
    let bassSource = null;
    let otherSource = null;
    if (instAudioEl && vocalsAudioEl) {
      instSource = ctx.createMediaElementSource(instAudioEl);
      vocalsSource = ctx.createMediaElementSource(vocalsAudioEl);
      instSource.connect(aiInstGain);
      vocalsSource.connect(aiVocalsGain);
      aiInstGain.connect(aiBranchGain);
      aiVocalsGain.connect(aiBranchGain);
      if (extraStems && extraStems.drums && extraStems.bass && extraStems.other) {
        drumsSource = ctx.createMediaElementSource(extraStems.drums);
        bassSource = ctx.createMediaElementSource(extraStems.bass);
        otherSource = ctx.createMediaElementSource(extraStems.other);
        drumsSource.connect(aiDrumsGain);
        bassSource.connect(aiBassGain);
        otherSource.connect(aiOtherGain);
        aiDrumsGain.connect(aiBranchGain);
        aiBassGain.connect(aiBranchGain);
        aiOtherGain.connect(aiBranchGain);
      }
      aiBranchGain.connect(preEqBus);
    }

    preEqBus.connect(autoGainNode);
    autoGainNode.connect(lowEQ);
    lowEQ.connect(midEQ);
    midEQ.connect(highEQ);
    highEQ.connect(subEQ);
    subEQ.connect(vocalEQ);
    vocalEQ.connect(airEQ);
    airEQ.connect(presetTrim);
    presetTrim.connect(djFilter);

    djFilter.connect(dryBypassGain);
    dryBypassGain.connect(postPitchBus);
    wetStretchGain.connect(postPitchBus);

    // Beat-Synced Dub Echo Out & Club Wash Reverb FX Sends (Post-Fader style into master bus!)
    const echoSendGain = ctx.createGain();
    echoSendGain.gain.value = 0;
    const echoDelay = ctx.createDelay(1.2);
    echoDelay.delayTime.value = 0.25;
    const echoHp = ctx.createBiquadFilter();
    echoHp.type = 'highpass';
    echoHp.frequency.value = 340;
    const echoFeedbackGain = ctx.createGain();
    echoFeedbackGain.gain.value = 0.52;
    const echoOutGain = ctx.createGain();
    echoOutGain.gain.value = 0.85;

    djFilter.connect(echoSendGain);
    echoSendGain.connect(echoDelay);
    echoDelay.connect(echoHp);
    echoHp.connect(echoFeedbackGain);
    echoFeedbackGain.connect(echoDelay);
    echoHp.connect(echoOutGain);
    echoOutGain.connect(this.masterGain);
    echoOutGain.connect(this.recordGain);

    const reverbSendGain = ctx.createGain();
    reverbSendGain.gain.value = 0;
    const reverbOutGain = ctx.createGain();
    reverbOutGain.gain.value = 0.72;
    djFilter.connect(reverbSendGain);
    if (this.reverbConvolver) {
      reverbSendGain.connect(this.reverbConvolver);
      this.reverbConvolver.connect(reverbOutGain);
      reverbOutGain.connect(this.masterGain);
      reverbOutGain.connect(this.recordGain);
    }

    // Speaker Bus
    postPitchBus.connect(speakerSendGain);
    speakerSendGain.connect(splitter);
    splitter.connect(gainLL, 0);
    splitter.connect(gainRL, 1);
    splitter.connect(gainLR, 0);
    splitter.connect(gainRR, 1);
    gainLL.connect(merger, 0, 0);
    gainRL.connect(merger, 0, 0);
    gainLR.connect(merger, 0, 1);
    gainRR.connect(merger, 0, 1);
    merger.connect(this.masterGain);

    // Earphone Device Bus
    postPitchBus.connect(earphoneSendGain);
    earphoneSendGain.connect(this.earphoneMasterGain);

    // Stereo Mix Recorder Bus
    postPitchBus.connect(recSendGain);
    recSendGain.connect(this.recordGain);

    // VU Meter Tap
    postPitchBus.connect(meterGain);
    meterGain.connect(analyser);

    const strip = {
      source,
      instSource,
      vocalsSource,
      midDirectGain,
      midBassKeepGain,
      midAirKeepGain,
      midSoloGain,
      sideKeepGain,
      dspBranchGain,
      aiInstGain,
      aiVocalsGain,
      aiDrumsGain,
      aiBassGain,
      aiOtherGain,
      aiBranchGain,
      autoGainNode,
      autoGainDb: 0,
      echoSendGain,
      echoDelay,
      echoFeedbackGain,
      reverbSendGain,
      vocalLevel: 1.0,
      vocalSolo: false,
      useAiStems: false,
      mode4Stem: false,
      stemLevels: { vocals: 1, drums: 1, bass: 1, other: 1 },
      lowEQ,
      midEQ,
      highEQ,
      subEQ,
      vocalEQ,
      airEQ,
      presetTrim,
      djFilter,
      dryBypassGain,
      wetStretchGain,
      stretchNode: null,
      semitones: 0,
      speakerSendGain,
      earphoneSendGain,
      recSendGain,
      meterGain,
      analyser,
      splitter,
      merger,
      gainLL,
      gainRL,
      gainLR,
      gainRR,
      panMode: this.deckPanModes[deckId] || 'LR',
      dataArray: new Uint8Array(analyser.frequencyBinCount)
    };
    this.channels[deckId] = strip;
    this._applyPanMatrix(strip, true);

    // Initialize SignalsmithStretch WASM AudioWorklet node in background for semitone pitch shifting
    SignalsmithStretch(ctx)
      .then((node) => {
        strip.stretchNode = node;
        node.schedule({ active: true, semitones: strip.semitones });
        djFilter.connect(node);
        node.connect(wetStretchGain);
      })
      .catch(() => {});

    return strip;
  }

  setDeckVocalMix(deckId, { level = 1.0, solo = false } = {}) {
    const strip = this.channels[deckId];
    if (!strip || !this.ctx) return;
    const now = this.ctx.currentTime;
    const g = Math.max(0, Math.min(1, level));
    strip.vocalLevel = g;
    strip.vocalSolo = Boolean(solo);

    if (solo) {
      strip.midDirectGain.gain.setTargetAtTime(0, now, 0.018);
      strip.midBassKeepGain.gain.setTargetAtTime(0, now, 0.018);
      strip.midAirKeepGain.gain.setTargetAtTime(0, now, 0.018);
      strip.midSoloGain.gain.setTargetAtTime(1.15, now, 0.018);
      strip.sideKeepGain.gain.setTargetAtTime(0.1, now, 0.018);

      strip.aiInstGain.gain.setTargetAtTime(0, now, 0.018);
      strip.aiVocalsGain.gain.setTargetAtTime(1.0, now, 0.018);
    } else {
      const removed = 1 - g;
      strip.midDirectGain.gain.setTargetAtTime(g, now, 0.018);
      strip.midBassKeepGain.gain.setTargetAtTime(removed, now, 0.018);
      strip.midAirKeepGain.gain.setTargetAtTime(removed * 0.55, now, 0.018);
      strip.midSoloGain.gain.setTargetAtTime(0, now, 0.018);
      strip.sideKeepGain.gain.setTargetAtTime(1 + removed * 0.14, now, 0.018);

      strip.aiInstGain.gain.setTargetAtTime(1.0, now, 0.018);
      strip.aiVocalsGain.gain.setTargetAtTime(g, now, 0.018);
    }
  }

  setDeckAiBranch(deckId, useAiStems, { mode4Stem = false } = {}) {
    const strip = this.channels[deckId];
    if (!strip || !this.ctx) return;
    const now = this.ctx.currentTime;
    strip.useAiStems = Boolean(useAiStems);
    strip.mode4Stem = Boolean(useAiStems && mode4Stem);
    strip.dspBranchGain.gain.setTargetAtTime(useAiStems ? 0 : 1, now, 0.02);
    strip.aiBranchGain.gain.setTargetAtTime(useAiStems ? 1 : 0, now, 0.02);
    if (strip.mode4Stem) {
      strip.aiInstGain.gain.setTargetAtTime(0, now, 0.02);
      this.setDeck4StemLevels(deckId, strip.stemLevels);
    } else if (useAiStems) {
      strip.aiDrumsGain.gain.setTargetAtTime(0, now, 0.02);
      strip.aiBassGain.gain.setTargetAtTime(0, now, 0.02);
      strip.aiOtherGain.gain.setTargetAtTime(0, now, 0.02);
      this.setDeckVocalMix(deckId, { level: strip.vocalLevel, solo: strip.vocalSolo });
    }
  }

  setDeck4StemLevels(deckId, levels = {}) {
    const strip = this.channels[deckId];
    if (!strip || !this.ctx) return;
    const now = this.ctx.currentTime;
    Object.assign(strip.stemLevels, levels);
    if (!strip.mode4Stem) return;
    const clamp = (v) => Math.max(0, Math.min(1.2, Number.isFinite(v) ? v : 1));
    strip.aiVocalsGain.gain.setTargetAtTime(clamp(strip.stemLevels.vocals), now, 0.02);
    strip.aiDrumsGain.gain.setTargetAtTime(clamp(strip.stemLevels.drums), now, 0.02);
    strip.aiBassGain.gain.setTargetAtTime(clamp(strip.stemLevels.bass), now, 0.02);
    strip.aiOtherGain.gain.setTargetAtTime(clamp(strip.stemLevels.other), now, 0.02);
  }

  setDeckSemitones(deckId, semitones) {
    const strip = this.channels[deckId];
    if (!strip || !this.ctx) return;
    strip.semitones = semitones;
    const now = this.ctx.currentTime;
    if (strip.stretchNode && Math.abs(semitones) > 0.05) {
      strip.stretchNode.schedule({ active: true, semitones });
      strip.dryBypassGain.gain.setTargetAtTime(0, now, 0.02);
      strip.wetStretchGain.gain.setTargetAtTime(1, now, 0.02);
    } else {
      strip.dryBypassGain.gain.setTargetAtTime(1, now, 0.02);
      strip.wetStretchGain.gain.setTargetAtTime(0, now, 0.02);
    }
  }

  setDeckPanMode(deckId, mode) {
    const valid = ['L', 'R', 'LR'].includes(mode) ? mode : 'LR';
    this.deckPanModes[deckId] = valid;
    const strip = this.channels[deckId];
    if (strip) {
      strip.panMode = valid;
      this._applyPanMatrix(strip, false);
    }
  }

  getDeckPanMode(deckId) {
    return this.deckPanModes[deckId] || 'LR';
  }

  _applyPanMatrix(strip, immediate = false) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const effectiveMode = this.multiDeviceMode !== 'off' ? 'LR' : strip.panMode;

    let ll = 1, rl = 0, lr = 0, rr = 1;
    if (effectiveMode === 'L') {
      ll = 0.62;
      rl = 0.62;
      lr = 0.0;
      rr = 0.0;
    } else if (effectiveMode === 'R') {
      ll = 0.0;
      rl = 0.0;
      lr = 0.62;
      rr = 0.62;
    }

    if (immediate) {
      strip.gainLL.gain.setValueAtTime(ll, now);
      strip.gainRL.gain.setValueAtTime(rl, now);
      strip.gainLR.gain.setValueAtTime(lr, now);
      strip.gainRR.gain.setValueAtTime(rr, now);
    } else {
      strip.gainLL.gain.setTargetAtTime(ll, now, 0.015);
      strip.gainRL.gain.setTargetAtTime(rl, now, 0.015);
      strip.gainLR.gain.setTargetAtTime(lr, now, 0.015);
      strip.gainRR.gain.setTargetAtTime(rr, now, 0.015);
    }
  }

  updateDeckEQ(deckId, { low, mid, high, filter, color }) {
    const strip = this.channels[deckId];
    if (!strip || !this.ctx) return;
    const now = this.ctx.currentTime;

    if (typeof low === 'number') strip.lowEQ.gain.setTargetAtTime(low, now, 0.02);
    if (typeof mid === 'number') strip.midEQ.gain.setTargetAtTime(mid, now, 0.02);
    if (typeof high === 'number') strip.highEQ.gain.setTargetAtTime(high, now, 0.02);

    if (color && strip.subEQ) {
      strip.subEQ.gain.setTargetAtTime(color.sub || 0, now, 0.06);
      strip.vocalEQ.gain.setTargetAtTime(color.vocal || 0, now, 0.06);
      strip.airEQ.gain.setTargetAtTime(color.air || 0, now, 0.06);
      strip.presetTrim.gain.setTargetAtTime(Math.pow(10, (color.trim || 0) / 20), now, 0.06);
    }

    if (typeof filter === 'number') {
      if (Math.abs(filter) < 0.05) {
        strip.djFilter.type = 'lowpass';
        strip.djFilter.frequency.setTargetAtTime(20000, now, 0.03);
        strip.djFilter.Q.setTargetAtTime(0.7, now, 0.03);
      } else if (filter < 0) {
        strip.djFilter.type = 'lowpass';
        const norm = 1 + filter;
        const freq = 160 * Math.pow(125, norm);
        strip.djFilter.frequency.setTargetAtTime(freq, now, 0.03);
        strip.djFilter.Q.setTargetAtTime(1.8, now, 0.03);
      } else {
        strip.djFilter.type = 'highpass';
        const freq = 35 * Math.pow(135, filter);
        strip.djFilter.frequency.setTargetAtTime(freq, now, 0.03);
        strip.djFilter.Q.setTargetAtTime(1.6, now, 0.03);
      }
    }
  }

  setDeckBusGains(deckId, { speakerGain, earphoneGain, recordGain }) {
    const strip = this.channels[deckId];
    if (!strip || !this.ctx) return;
    const now = this.ctx.currentTime;
    const spk = Math.max(0, speakerGain);
    const ear = Math.max(0, earphoneGain);
    const rec = Math.max(0, typeof recordGain === 'number' ? recordGain : spk);
    strip.speakerSendGain.gain.setTargetAtTime(spk, now, 0.015);
    strip.earphoneSendGain.gain.setTargetAtTime(ear, now, 0.015);
    strip.recSendGain.gain.setTargetAtTime(rec, now, 0.015);
    strip.meterGain.gain.setTargetAtTime(Math.max(spk, ear), now, 0.015);
  }

  getDeckLevel(deckId) {
    const strip = this.channels[deckId];
    if (!strip) return 0;
    strip.analyser.getByteFrequencyData(strip.dataArray);
    let sum = 0;
    const len = strip.dataArray.length;
    for (let i = 0; i < len; i++) sum += strip.dataArray[i];
    return Math.min(1, (sum / (len * 255)) * 2.35);
  }

  // ==================== LIVE DJ MIXSET MP3 RECORDER ====================
  startMixRecording() {
    this.ensureContext();
    if (this.isRecording || !this.recordDest) return false;

    const mimeCandidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4'
    ];
    const mimeType = mimeCandidates.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';

    this.recordedChunks = [];
    this.mediaRecorder = mimeType
      ? new MediaRecorder(this.recordDest.stream, { mimeType, audioBitsPerSecond: 256000 })
      : new MediaRecorder(this.recordDest.stream);

    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        this.recordedChunks.push(e.data);
      }
    };

    this.mediaRecorder.start(500);
    this.isRecording = true;
    this.recordStartTime = performance.now();
    return true;
  }

  getRecordingElapsedSeconds() {
    if (!this.isRecording) return 0;
    return (performance.now() - this.recordStartTime) / 1000;
  }

  stopMixRecording() {
    return new Promise((resolve, reject) => {
      if (!this.isRecording || !this.mediaRecorder) {
        resolve(null);
        return;
      }
      const rec = this.mediaRecorder;
      rec.onstop = async () => {
        this.isRecording = false;
        this.mediaRecorder = null;
        try {
          const rawBlob = new Blob(this.recordedChunks, { type: rec.mimeType || 'audio/webm' });
          this.recordedChunks = [];
          try {
            const res = await fetch('/api/convert-mp3', {
              method: 'POST',
              body: rawBlob
            });
            if (res.ok) {
              const mp3Blob = await res.blob();
              resolve({ blob: mp3Blob, ext: 'mp3' });
              return;
            }
          } catch {}
          resolve({ blob: rawBlob, ext: 'webm' });
        } catch (err) {
          reject(err);
        }
      };
      rec.stop();
    });
  }

  // ==================== BPM DETECTION + 3-BAND RGB WAVEFORM + INTRO/OUTRO AUTOCUE ====================
  async analyzeAudioBufferFull(arrayBuffer, bars = 160) {
    try {
      const ctx = this.ensureContext();
      const audioBuffer = await ctx.decodeAudioData(arrayBuffer.slice(0));
      const rgb = this._computeRGBWaveform(audioBuffer, bars);
      const cues = this._detectIntroOutroCues(audioBuffer);
      const beat = await this._detectBpmAndOffset(audioBuffer);
      return {
        duration: audioBuffer.duration,
        bpm: beat.bpm,
        beatOffset: beat.offset,
        musicalKey: beat.musicalKey || null,
        camelot: beat.camelot || null,
        trimDb: typeof beat.trimDb === 'number' ? beat.trimDb : 0,
        introSec: cues.introSec,
        outroSec: cues.outroSec,
        rgb
      };
    } catch {
      return null;
    }
  }

  // Liquidsoap autocue / Mixxx AutoDJ style RMS silence & energy boundary detector
  _detectIntroOutroCues(audioBuffer) {
    const dur = audioBuffer.duration || 0;
    if (dur < 8) return { introSec: 0, outroSec: dur };

    const raw = audioBuffer.getChannelData(0);
    const sr = audioBuffer.sampleRate || 44100;
    const winSamples = Math.max(512, Math.floor(sr * 0.25));
    const totalWins = Math.floor(raw.length / winSamples);
    const hop = Math.max(1, Math.floor(winSamples / 64));

    const introThresh = 0.012; // ~ -38 dB
    const outroThresh = 0.018; // ~ -35 dB

    let introWin = 0;
    const maxIntroWins = Math.min(totalWins, Math.floor(Math.min(16, dur * 0.18) / 0.25));
    for (let w = 0; w < maxIntroWins; w++) {
      let sumSq = 0;
      let count = 0;
      const base = w * winSamples;
      for (let i = 0; i < winSamples; i += hop) {
        const s = raw[base + i];
        sumSq += s * s;
        count++;
      }
      if (Math.sqrt(sumSq / Math.max(1, count)) >= introThresh) {
        introWin = w;
        break;
      }
    }

    let outroWin = totalWins - 1;
    const minOutroWin = Math.max(0, Math.floor(Math.max(dur * 0.7, dur - 28) / 0.25));
    for (let w = totalWins - 1; w >= minOutroWin; w--) {
      let sumSq = 0;
      let count = 0;
      const base = w * winSamples;
      for (let i = 0; i < winSamples; i += hop) {
        const s = raw[base + i];
        sumSq += s * s;
        count++;
      }
      if (Math.sqrt(sumSq / Math.max(1, count)) >= outroThresh) {
        outroWin = w;
        break;
      }
    }

    return {
      introSec: Math.max(0, introWin * 0.25 - 0.1),
      outroSec: Math.min(dur, (outroWin + 1) * 0.25)
    };
  }

  async _detectBpmAndOffset(audioBuffer) {
    try {
      const dur = audioBuffer.duration;
      if (!Number.isFinite(dur) || dur < 3) return { bpm: null, offset: 0, musicalKey: null, camelot: null, trimDb: 0 };

      const ch0 = audioBuffer.getChannelData(0);
      const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
      const srcSr = audioBuffer.sampleRate || 44100;
      const step = Math.max(1, Math.round(srcSr / 11025));
      const sr = srcSr / step;
      const maxSamples = Math.min(ch0.length, Math.floor(180 * srcSr));
      const outLen = Math.floor(maxSamples / step);
      if (outLen < sr * 3) return { bpm: null, offset: 0, musicalKey: null, camelot: null, trimDb: 0 };

      const samples = new Float32Array(outLen);
      for (let i = 0, p = 0; i < outLen; i++, p += step) {
        samples[i] = ch1 ? 0.5 * (ch0[p] + ch1[p]) : ch0[p];
      }

      const res = analyzeMonoPcmFull(samples, sr);
      return {
        bpm: res.bpm,
        offset: res.beatOffset || 0,
        musicalKey: res.musicalKey,
        camelot: res.camelot,
        trimDb: res.trimDb
      };
    } catch {
      return { bpm: null, offset: 0, musicalKey: null, camelot: null, trimDb: 0 };
    }
  }

  _computeRGBWaveform(audioBuffer, bars = 160) {
    const raw = audioBuffer.getChannelData(0);
    const sr = audioBuffer.sampleRate || 44100;
    const blockSize = Math.max(1, Math.floor(raw.length / bars));

    const lowArr = new Float32Array(bars);
    const midArr = new Float32Array(bars);
    const highArr = new Float32Array(bars);

    // 1-pole crossover coefficients (~250Hz low/mid, ~2600Hz mid/high)
    const step = Math.max(1, Math.floor(blockSize / 128));
    const effSr = sr / step;
    const alphaLow = Math.min(0.95, (2 * Math.PI * 250) / (2 * Math.PI * 250 + effSr));
    const alphaHigh = Math.min(0.95, (2 * Math.PI * 2600) / (2 * Math.PI * 2600 + effSr));

    let maxTotal = 0.001;
    let maxL = 0.001, maxM = 0.001, maxH = 0.001;

    for (let i = 0; i < bars; i++) {
      const start = i * blockSize;
      let lp250 = 0;
      let lp2600 = 0;
      let sumL = 0, sumM = 0, sumH = 0;
      let count = 0;

      for (let j = 0; j < blockSize && start + j < raw.length; j += step) {
        const x = raw[start + j];
        lp250 += alphaLow * (x - lp250);
        lp2600 += alphaHigh * (x - lp2600);
        const l = Math.abs(lp250);
        const m = Math.abs(lp2600 - lp250);
        const h = Math.abs(x - lp2600);
        sumL += l;
        sumM += m;
        sumH += h;
        count++;
      }

      if (count > 0) {
        lowArr[i] = sumL / count;
        midArr[i] = sumM / count;
        highArr[i] = sumH / count;
        if (lowArr[i] > maxL) maxL = lowArr[i];
        if (midArr[i] > maxM) maxM = midArr[i];
        if (highArr[i] > maxH) maxH = highArr[i];
        const tot = lowArr[i] + midArr[i] + highArr[i];
        if (tot > maxTotal) maxTotal = tot;
      }
    }

    const peaks = new Float32Array(bars);
    for (let i = 0; i < bars; i++) {
      const tot = lowArr[i] + midArr[i] + highArr[i];
      peaks[i] = Math.max(0.08, tot / maxTotal);
      lowArr[i] = Math.min(1, lowArr[i] / maxL);
      midArr[i] = Math.min(1, midArr[i] / maxM);
      highArr[i] = Math.min(1, highArr[i] / maxH);
    }

    return { peaks, low: lowArr, mid: midArr, high: highArr };
  }

  _initCrackleGenerator() {
    const ctx = this.ctx;
    const seconds = 5;
    const length = ctx.sampleRate * seconds;
    const buffer = ctx.createBuffer(2, length, ctx.sampleRate);

    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      let lastOut = 0;
      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1;
        lastOut = (lastOut + 0.04 * white) / 1.04;
        let sample = lastOut * 0.14;
        const r = Math.random();
        if (r > 0.99965) {
          sample += (Math.random() * 0.65 + 0.25) * (Math.random() < 0.5 ? 1 : -1);
        } else if (r > 0.9978) {
          sample += Math.random() * 0.16 * (Math.random() < 0.5 ? 1 : -1);
        }
        data[i] = sample;
      }
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;

    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1950;
    bp.Q.value = 0.65;

    const gain = ctx.createGain();
    gain.gain.value = 0;

    src.connect(bp);
    bp.connect(gain);
    gain.connect(this.masterGain);
    gain.connect(this.recordGain);
    src.start();

    this.crackleSource = src;
    this.crackleGain = gain;
    this._syncCrackleGain();
  }

  setCrackleEnabled(enabled) {
    this.ensureContext();
    this.crackleEnabled = Boolean(enabled);
    this._syncCrackleGain();
  }

  setCrackleLevel(level) {
    this.crackleLevel = Math.max(0, Math.min(1, level));
    if (this.ctx) this._syncCrackleGain();
  }

  _syncCrackleGain() {
    if (!this.crackleGain || !this.ctx) return;
    const target = this.crackleEnabled ? this.crackleLevel * 0.24 : 0;
    this.crackleGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.05);
  }

  playScratchGrain(speedNorm, deckId = null) {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sawtooth';
    const baseFreq = 95 + Math.min(520, Math.abs(speedNorm) * 280);
    osc.frequency.setValueAtTime(baseFreq, now);
    gain.gain.setValueAtTime(0.025, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);

    const toEarphoneOnly =
      (this.multiDeviceMode === 'A-spk-B-ear' && deckId === 'B') ||
      (this.multiDeviceMode === 'A-ear-B-spk' && deckId === 'A');

    if (toEarphoneOnly && this.earphoneMasterGain) {
      osc.connect(gain);
      gain.connect(this.earphoneMasterGain);
    } else {
      const panner = this.ctx.createStereoPanner();
      const panMode = this.multiDeviceMode === 'off' && deckId ? this.getDeckPanMode(deckId) : 'LR';
      panner.pan.value = panMode === 'L' ? -1 : panMode === 'R' ? 1 : 0;
      osc.connect(gain);
      gain.connect(panner);
      panner.connect(this.masterGain);
      gain.connect(this.recordGain);
    }
    osc.start(now);
    osc.stop(now + 0.05);
  }

  triggerFX(type) {
    const ctx = this.ensureContext();
    const now = ctx.currentTime;

    const connectToOut = (node) => {
      node.connect(this.masterGain);
      node.connect(this.recordGain);
    };

    if (type === 'needle') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(135, now);
      osc.frequency.exponentialRampToValueAtTime(34, now + 0.16);
      gain.gain.setValueAtTime(0.55, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
      osc.connect(gain);
      connectToOut(gain);
      osc.start(now);
      osc.stop(now + 0.22);

      const noiseLen = Math.floor(ctx.sampleRate * 0.28);
      const buf = ctx.createBuffer(1, noiseLen, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < noiseLen; i++) {
        d[i] = Math.random() > 0.96 ? (Math.random() * 2 - 1) * 0.45 : (Math.random() * 2 - 1) * 0.04;
      }
      const nSrc = ctx.createBufferSource();
      nSrc.buffer = buf;
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.28, now);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
      nSrc.connect(nGain);
      connectToOut(nGain);
      nSrc.start(now);
    } else if (type === 'backspin') {
      const dur = 0.65;
      const osc = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      const flt = ctx.createBiquadFilter();
      const gain = ctx.createGain();

      osc.type = 'sawtooth';
      osc2.type = 'triangle';
      osc.frequency.setValueAtTime(220, now);
      osc.frequency.exponentialRampToValueAtTime(1180, now + 0.28);
      osc.frequency.exponentialRampToValueAtTime(85, now + dur);

      osc2.frequency.setValueAtTime(330, now);
      osc2.frequency.exponentialRampToValueAtTime(1640, now + 0.28);
      osc2.frequency.exponentialRampToValueAtTime(110, now + dur);

      flt.type = 'bandpass';
      flt.frequency.setValueAtTime(900, now);
      flt.frequency.exponentialRampToValueAtTime(2800, now + 0.3);
      flt.Q.value = 2.2;

      gain.gain.setValueAtTime(0.32, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + dur);

      osc.connect(flt);
      osc2.connect(flt);
      flt.connect(gain);
      connectToOut(gain);
      osc.start(now);
      osc2.start(now);
      osc.stop(now + dur);
      osc2.stop(now + dur);
    } else if (type === 'siren') {
      const dur = 1.25;
      const osc = ctx.createOscillator();
      const lfo = ctx.createOscillator();
      const lfoGain = ctx.createGain();
      const gain = ctx.createGain();

      osc.type = 'square';
      osc.frequency.setValueAtTime(660, now);

      lfo.type = 'triangle';
      lfo.frequency.setValueAtTime(5.5, now);
      lfoGain.gain.setValueAtTime(190, now);

      const flt = ctx.createBiquadFilter();
      flt.type = 'lowpass';
      flt.frequency.value = 1900;

      gain.gain.setValueAtTime(0.18, now);
      gain.gain.setValueAtTime(0.18, now + dur * 0.75);
      gain.gain.exponentialRampToValueAtTime(0.001, now + dur);

      lfo.connect(lfoGain);
      lfoGain.connect(osc.frequency);
      osc.connect(flt);
      flt.connect(gain);
      connectToOut(gain);

      osc.start(now);
      lfo.start(now);
      osc.stop(now + dur);
      lfo.stop(now + dur);
    } else if (type === 'horn') {
      const freqs = [392, 493.88, 587.33, 783.99];
      const dur = 0.62;
      freqs.forEach((f) => {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(f * 0.94, now);
        osc.frequency.exponentialRampToValueAtTime(f, now + 0.05);
        g.gain.setValueAtTime(0.08, now);
        g.gain.setValueAtTime(0.08, now + dur * 0.78);
        g.gain.exponentialRampToValueAtTime(0.0008, now + dur);
        osc.connect(g);
        connectToOut(g);
        osc.start(now);
        osc.stop(now + dur);
      });
    }
  }
}

export const audioEngine = new AudioEngine();
