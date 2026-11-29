// Shared Multi-Band Onset BPM, Krumhansl-Schmuckler Camelot Key, and LUFS/RMS Auto-Gain DSP
// Used identically by both Node.js (server.js) and Browser Web Audio (audioEngine.js)

const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

// Camelot Wheel notation mapped by tonic pitch class (0 = C .. 11 = B)
const CAMELOT_MAJOR = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
const CAMELOT_MINOR = ['5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A', '8A', '3A', '10A'];

// Temperley / Krumhansl-Kessler perceptual key profiles
const PROFILE_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const PROFILE_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function selectActiveWindow(samples, sr, maxLenSec = 45) {
  const dur = samples.length / sr;
  const analyzeLenSec = Math.min(maxLenSec, dur);
  let startSec = 0;
  if (dur > maxLenSec + 10) {
    const minStart = Math.min(8, dur * 0.06);
    const maxStart = Math.max(minStart, dur * 0.9 - analyzeLenSec);
    const scanHop = Math.max(1, Math.floor(sr * 0.02));
    let bestEnergy = -1;
    for (let s = minStart; s <= maxStart; s += 4) {
      const iStart = Math.floor(s * sr);
      const iEnd = Math.min(samples.length, Math.floor((s + analyzeLenSec) * sr));
      let eSum = 0;
      let cnt = 0;
      for (let i = iStart; i < iEnd; i += scanHop) {
        const v = samples[i];
        eSum += v * v;
        cnt++;
      }
      const rms = eSum / Math.max(1, cnt);
      if (rms > bestEnergy) {
        bestEnergy = rms;
        startSec = s;
      }
    }
  }
  const startIdx = Math.floor(startSec * sr);
  const endIdx = Math.min(samples.length, Math.floor((startSec + analyzeLenSec) * sr));
  return { slice: samples.subarray(startIdx, endIdx), startSec };
}

export function detectBpmFromMonoPcm(samples, sr) {
  const dur = samples.length / sr;
  if (!Number.isFinite(dur) || dur < 3.5) return { bpm: null, beatOffset: 0 };

  const { slice, startSec } = selectActiveWindow(samples, sr, 45);
  const frameSize = Math.max(32, Math.floor(sr * 0.02));
  const hop = Math.max(8, Math.floor(sr * 0.005));
  const onsetSr = sr / hop;
  const numFrames = Math.floor((slice.length - frameSize) / hop);
  if (numFrames < onsetSr * 3.5) return { bpm: null, beatOffset: 0 };

  // 1-pole 180Hz low-pass separating kick drum band from snare/hi-hat transients
  const alpha = (2 * Math.PI * 180) / (2 * Math.PI * 180 + sr);
  const lowArr = new Float32Array(slice.length);
  let lp = 0;
  for (let i = 0; i < slice.length; i++) {
    lp += alpha * (slice[i] - lp);
    lowArr[i] = lp;
  }

  const lowE = new Float32Array(numFrames);
  const highE = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const base = f * hop;
    let sL = 0;
    let sH = 0;
    for (let i = 0; i < frameSize; i++) {
      const l = lowArr[base + i];
      const h = slice[base + i] - l;
      sL += l * l;
      sH += h * h;
    }
    lowE[f] = Math.log1p(25 * Math.sqrt(sL / frameSize));
    highE[f] = Math.log1p(25 * Math.sqrt(sH / frameSize));
  }

  const onset = new Float32Array(numFrames);
  for (let f = 1; f < numFrames; f++) {
    const dL = Math.max(0, lowE[f] - lowE[f - 1]);
    const dH = Math.max(0, highE[f] - highE[f - 1]);
    onset[f] = 0.65 * dL + 0.35 * dH;
  }

  // Subtract local moving average (~0.3s window) & half-wave rectify
  const win = Math.floor(onsetSr * 0.15);
  const odf = new Float32Array(numFrames);
  let running = 0;
  for (let i = 0; i < Math.min(win, numFrames); i++) running += onset[i];
  let odfEnergy = 0;
  for (let f = 0; f < numFrames; f++) {
    if (f + win < numFrames) running += onset[f + win];
    if (f - win - 1 >= 0) running -= onset[f - win - 1];
    const count = Math.min(numFrames - 1, f + win) - Math.max(0, f - win) + 1;
    const v = Math.max(0, onset[f] - running / count);
    odf[f] = v;
    odfEnergy += v;
  }
  if (odfEnergy < 1e-4) return { bpm: null, beatOffset: 0 };

  const minBpm = 68;
  const maxBpm = 176;
  const minLag = Math.max(4, Math.floor((60 / maxBpm) * onsetSr));
  const maxLag = Math.ceil((60 / minBpm) * onsetSr);
  const maxAcLag = Math.min(numFrames - 1, maxLag * 2 + 2);
  const ac = new Float32Array(maxAcLag + 2);

  for (let lag = minLag; lag <= maxAcLag; lag++) {
    let sum = 0;
    const len = numFrames - lag;
    for (let i = 0; i < len; i++) sum += odf[i] * odf[i + lag];
    ac[lag] = sum / Math.max(1, len);
  }

  let bestLag = minLag;
  let bestScore = -1;
  const scores = new Float32Array(maxLag + 2);
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (60 * onsetSr) / lag;
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 118) / 0.58, 2));
    const harm2 = lag * 2 <= maxAcLag ? ac[lag * 2] : 0;
    const halfIdx = Math.round(lag / 2);
    const harmHalf = halfIdx >= minLag ? ac[halfIdx] : 0;
    const score = (ac[lag] + 0.5 * harm2 + 0.2 * harmHalf) * prior;
    scores[lag] = score;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  if (bestScore <= 0) return { bpm: null, beatOffset: 0 };

  // Parabolic sub-frame peak refinement for 0.1 BPM precision
  let refinedLag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const y0 = scores[bestLag - 1];
    const y1 = scores[bestLag];
    const y2 = scores[bestLag + 1];
    const denom = y0 - 2 * y1 + y2;
    if (Math.abs(denom) > 1e-9) {
      const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom));
      refinedLag = bestLag + delta;
    }
  }

  const bpm = Math.round(((60 * onsetSr) / refinedLag) * 10) / 10;

  // Beat-grid downbeat phase alignment
  const period = refinedLag;
  const steps = Math.max(1, Math.round(period));
  let bestPhase = 0;
  let bestPhaseScore = -1;
  for (let p = 0; p < steps; p++) {
    let s = 0;
    for (let pos = p; pos < numFrames; pos += period) {
      s += odf[Math.round(pos)] || 0;
    }
    if (s > bestPhaseScore) {
      bestPhaseScore = s;
      bestPhase = p;
    }
  }

  const beatSec = 60 / bpm;
  const globalOffset = (((startSec + bestPhase / onsetSr) % beatSec) + beatSec) % beatSec;
  return { bpm, beatOffset: Math.round(globalOffset * 1000) / 1000 };
}

// Fast Goertzel Pitch-Class Chroma + Krumhansl-Schmuckler Camelot Key Estimator
export function detectKeyFromMonoPcm(samples, sr) {
  const dur = samples.length / sr;
  if (!Number.isFinite(dur) || dur < 3.5) return null;

  const { slice } = selectActiveWindow(samples, sr, 30);
  const frameLen = Math.min(4096, Math.max(1024, Math.floor(sr * 0.25)));
  const hop = Math.floor(frameLen * 1.5);
  const chroma = new Float64Array(12);

  // Precompute Hann window and Goertzel coefficients for MIDI notes C2 (36) .. B5 (83)
  const hann = new Float32Array(frameLen);
  for (let i = 0; i < frameLen; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (frameLen - 1)));
  }

  const bins = [];
  for (let midi = 36; midi <= 83; midi++) {
    const freq = 440 * Math.pow(2, (midi - 69) / 12);
    if (freq >= sr * 0.45) continue;
    const w = (2 * Math.PI * freq) / sr;
    bins.push({
      pc: midi % 12,
      coeff: 2 * Math.cos(w),
      weight: midi >= 48 && midi <= 72 ? 1.25 : 0.85
    });
  }

  const maxFrames = 32;
  const totalPossible = Math.max(1, Math.floor((slice.length - frameLen) / hop));
  const frameStride = Math.max(1, Math.floor(totalPossible / maxFrames));
  const windowed = new Float32Array(frameLen);

  let framesUsed = 0;
  for (let f = 0; f < totalPossible && framesUsed < maxFrames; f += frameStride) {
    const offset = f * hop;
    let rms = 0;
    for (let i = 0; i < frameLen; i++) {
      const v = slice[offset + i] * hann[i];
      windowed[i] = v;
      rms += v * v;
    }
    if (rms < 1e-6) continue;
    framesUsed++;

    for (let b = 0; b < bins.length; b++) {
      const { pc, coeff, weight } = bins[b];
      let s0 = 0;
      let s1 = 0;
      let s2 = 0;
      for (let i = 0; i < frameLen; i++) {
        s0 = windowed[i] + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
      }
      const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
      if (power > 0) chroma[pc] += Math.sqrt(power) * weight;
    }
  }

  let chromaSum = 0;
  for (let i = 0; i < 12; i++) chromaSum += chroma[i];
  if (chromaSum < 1e-5) return null;

  const meanC = chromaSum / 12;
  let bestCorr = -Infinity;
  let bestKey = { tonic: 0, mode: 'major' };

  const scoreProfile = (profile, mode) => {
    let meanP = 0;
    for (let i = 0; i < 12; i++) meanP += profile[i];
    meanP /= 12;

    for (let tonic = 0; tonic < 12; tonic++) {
      let num = 0;
      let denC = 0;
      let denP = 0;
      for (let i = 0; i < 12; i++) {
        const dc = chroma[(tonic + i) % 12] - meanC;
        const dp = profile[i] - meanP;
        num += dc * dp;
        denC += dc * dc;
        denP += dp * dp;
      }
      const corr = num / Math.sqrt(Math.max(1e-12, denC * denP));
      if (corr > bestCorr) {
        bestCorr = corr;
        bestKey = { tonic, mode };
      }
    }
  };

  scoreProfile(PROFILE_MAJOR, 'major');
  scoreProfile(PROFILE_MINOR, 'minor');

  const isMajor = bestKey.mode === 'major';
  const note = NOTE_NAMES[bestKey.tonic];
  return {
    key: isMajor ? note : `${note}m`,
    camelot: isMajor ? CAMELOT_MAJOR[bestKey.tonic] : CAMELOT_MINOR[bestKey.tonic],
    tonic: bestKey.tonic,
    mode: bestKey.mode,
    confidence: Math.round(Math.max(0, bestCorr) * 100) / 100
  };
}

// Compute perceptual active-body RMS loudness & Auto-Gain trim (target -14 dBFS RMS ≈ club -14 LUFS)
export function detectLoudnessTrimDb(samples, sr) {
  if (!samples || samples.length < sr) return { rmsDb: -14, trimDb: 0 };
  const { slice } = selectActiveWindow(samples, sr, 45);
  const hop = Math.max(1, Math.floor(sr * 0.004));
  let sumSq = 0;
  let cnt = 0;
  for (let i = 0; i < slice.length; i += hop) {
    const v = slice[i];
    sumSq += v * v;
    cnt++;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, cnt));
  if (rms < 1e-5) return { rmsDb: -40, trimDb: 0 };
  const rmsDb = 20 * Math.log10(rms);
  const targetDb = -14.5;
  const trimDb = Math.max(-9, Math.min(9, Math.round((targetDb - rmsDb) * 10) / 10));
  return { rmsDb: Math.round(rmsDb * 10) / 10, trimDb };
}

export function analyzeMonoPcmFull(samples, sr) {
  const bpmRes = detectBpmFromMonoPcm(samples, sr);
  const keyRes = detectKeyFromMonoPcm(samples, sr);
  const loudRes = detectLoudnessTrimDb(samples, sr);
  return {
    bpm: bpmRes.bpm,
    beatOffset: bpmRes.beatOffset,
    musicalKey: keyRes ? keyRes.key : null,
    camelot: keyRes ? keyRes.camelot : null,
    rmsDb: loudRes.rmsDb,
    trimDb: loudRes.trimDb
  };
}

// Camelot Wheel harmonic compatibility check + minimal semitone shift to match
export function parseCamelot(code) {
  if (!code || typeof code !== 'string') return null;
  const m = code.trim().toUpperCase().match(/^(1[0-2]|[1-9])([AB])$/);
  if (!m) return null;
  return { num: parseInt(m[1], 10), letter: m[2] };
}

export function isCamelotCompatible(codeA, codeB) {
  const a = parseCamelot(codeA);
  const b = parseCamelot(codeB);
  if (!a || !b) return false;
  if (a.num === b.num) return true; // Same key or relative major/minor (8A <-> 8B)
  if (a.letter === b.letter) {
    const diff = Math.abs(a.num - b.num);
    return diff === 1 || diff === 11; // Adjacent on Camelot wheel
  }
  return false;
}

// Returns minimal semitone shift in [-6, +6] to shift source Camelot key onto target Camelot key
export function computeSemitoneShiftForCamelot(fromCode, toCode) {
  const a = parseCamelot(fromCode);
  const b = parseCamelot(toCode);
  if (!a || !b) return 0;
  // Moving +1 on Camelot wheel = +7 semitones (perfect fifth) mod 12
  const wheelSteps = (b.num - a.num + 12) % 12;
  let semis = (wheelSteps * 7) % 12;
  if (semis > 6) semis -= 12;
  return semis;
}

export function shiftCamelotBySemitones(code, semitones) {
  const parsed = parseCamelot(code);
  if (!parsed || !semitones) return code;
  // +1 semitone = +7 steps on Camelot circle (since 7 * 7 = 49 ≡ 1 mod 12)
  const steps = (((Math.round(semitones) * 7) % 12) + 12) % 12;
  const nextNum = ((parsed.num - 1 + steps) % 12) + 1;
  return `${nextNum}${parsed.letter}`;
}
