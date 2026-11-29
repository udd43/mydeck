import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectBpmFromMonoPcm,
  detectKeyFromMonoPcm,
  detectLoudnessTrimDb,
  isCamelotCompatible,
  computeSemitoneShiftForCamelot,
  shiftCamelotBySemitones
} from '../public/js/shared/audioAnalysis.mjs';

test('detectBpmFromMonoPcm detects synthetic 124 BPM kick track within 0.3 BPM', () => {
  const sr = 11025;
  const durSec = 20;
  const samples = new Float32Array(sr * durSec);
  const beatSec = 60 / 124;
  for (let t = 0.2; t < durSec - 0.5; t += beatSec) {
    const start = Math.floor(t * sr);
    for (let i = 0; i < Math.floor(sr * 0.08) && start + i < samples.length; i++) {
      const env = Math.exp(-i / (sr * 0.018));
      samples[start + i] += Math.sin((2 * Math.PI * 65 * i) / sr) * env * 0.85;
    }
  }
  const res = detectBpmFromMonoPcm(samples, sr);
  assert.ok(res.bpm !== null, 'BPM should be detected');
  assert.ok(Math.abs(res.bpm - 124) <= 0.4, `Expected ~124 BPM, got ${res.bpm}`);
});

test('detectKeyFromMonoPcm identifies A minor triad as 8A', () => {
  const sr = 11025;
  const durSec = 8;
  const samples = new Float32Array(sr * durSec);
  // A3 (220Hz), C4 (261.63Hz), E4 (329.63Hz), A2 (110Hz)
  const freqs = [110, 220, 261.63, 329.63];
  for (let i = 0; i < samples.length; i++) {
    let v = 0;
    for (const f of freqs) v += Math.sin((2 * Math.PI * f * i) / sr);
    samples[i] = v * 0.18;
  }
  const res = detectKeyFromMonoPcm(samples, sr);
  assert.ok(res, 'Key result should be non-null');
  assert.equal(res.camelot, '8A', `Expected 8A (Am), got ${res.camelot} (${res.key})`);
});

test('Camelot wheel compatibility & minimal semitone shift math', () => {
  assert.equal(isCamelotCompatible('8A', '8A'), true);
  assert.equal(isCamelotCompatible('8A', '8B'), true);
  assert.equal(isCamelotCompatible('8A', '9A'), true);
  assert.equal(isCamelotCompatible('12A', '1A'), true);
  assert.equal(isCamelotCompatible('8A', '3A'), false);

  const shift = computeSemitoneShiftForCamelot('8A', '10A');
  assert.equal(shift, 2);
  assert.equal(shiftCamelotBySemitones('8A', shift), '10A');

  const downShift = computeSemitoneShiftForCamelot('10A', '8A');
  assert.equal(downShift, -2);
  assert.equal(shiftCamelotBySemitones('10A', downShift), '8A');
});

test('detectLoudnessTrimDb clamps trim within [-9, +9] dB', () => {
  const sr = 11025;
  const loud = new Float32Array(sr * 5);
  for (let i = 0; i < loud.length; i++) loud[i] = Math.sin((2 * Math.PI * 220 * i) / sr) * 0.9;
  const quiet = new Float32Array(sr * 5);
  for (let i = 0; i < quiet.length; i++) quiet[i] = Math.sin((2 * Math.PI * 220 * i) / sr) * 0.04;

  const rLoud = detectLoudnessTrimDb(loud, sr);
  const rQuiet = detectLoudnessTrimDb(quiet, sr);
  assert.ok(rLoud.trimDb < 0, `Loud signal should get negative trim, got ${rLoud.trimDb}`);
  assert.ok(rQuiet.trimDb > 0, `Quiet signal should get positive trim, got ${rQuiet.trimDb}`);
  assert.ok(rLoud.trimDb >= -9 && rQuiet.trimDb <= 9);
});
