// vendored copy — do not edit. source: renoise-tracker/js/synth-gen.js
// (trackist frontend repo), copied 2026-12-24 by tools/refresh-vendor.sh.
// source sha256: 1f8dbecb23ec08d5111b2e86c704f26dc984c50fd6c396a091948371a00fac1b
// drift from the frontend engine is a bug: re-run
// tools/refresh-vendor.sh and the tests, commit the result.
// --- vendored body begins ---
// Renoise Web Tracker - Modular Synthesis Engines Suite
// Generates standard 16-bit 44.1kHz mono WAV audio buffers for Renoise instruments
// Engines:
// 1. Drum Synth (Kick, Snare, Hi-Hats, Clap, Tom, Rimshot, Crash/Cymbal)
// 2. Subtractive Synth (Dual Osc, Detune, Sub, SVF Filter LP/BP/HP + Envelopes + Drive)
// 3. Multi-Operator Additive Synth (8 Partials, Inharmonicity, Spectral Damping)
// 4. 2-Operator FM Synth (Carrier + Modulator with Frequency Ratio, Mod Index & Decay)
// 5. Basic 1-Operator Synth (Sine, Saw, Square, PWM Pulse, Triangle, Noise + ADSR)

import { pcm16ToWav } from './interop/wav-helper.js';

// --- DSP Helper Primitives ---

class StateVariableFilter {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.low = 0;
    this.band = 0;
    this.high = 0;
    this.notch = 0;
  }

  process(input, cutoffHz, q = 1.0, type = 'lp') {
    // Clamp cutoff between 20Hz and Nyquist * 0.95
    const fc = Math.max(20, Math.min(cutoffHz, this.sampleRate * 0.45));
    const f = 2.0 * Math.sin((Math.PI * fc) / this.sampleRate);
    const damping = Math.max(0.05, 1.0 / Math.max(0.1, q));

    this.high = input - this.low - damping * this.band;
    this.band += f * this.high;
    this.low += f * this.band;
    this.notch = this.high + this.low;

    // Soft limit filter state to prevent blowup
    this.band = Math.max(-4.0, Math.min(4.0, this.band));
    this.low = Math.max(-4.0, Math.min(4.0, this.low));

    if (type === 'hp') return this.high;
    if (type === 'bp') return this.band;
    if (type === 'notch') return this.notch;
    return this.low; // 'lp' default
  }
}

function softClip(x, drive = 1.0) {
  const d = Math.max(1.0, drive);
  return Math.tanh(x * d);
}

function generateOsc(type, phase, pulseWidth = 0.5) {
  const p = (phase % 1.0 + 1.0) % 1.0;
  switch (type) {
    case 'sine':
      return Math.sin(p * 2.0 * Math.PI);
    case 'saw':
      return 2.0 * p - 1.0;
    case 'square':
      return p < 0.5 ? 1.0 : -1.0;
    case 'pulse':
      return p < pulseWidth ? 1.0 : -1.0;
    case 'triangle':
      return 2.0 * Math.abs(2.0 * p - 1.0) - 1.0;
    case 'noise':
      return Math.random() * 2.0 - 1.0;
    default:
      return Math.sin(p * 2.0 * Math.PI);
  }
}

function findZeroCrossingLoop(pcm, sampleRate, periodSamples) {
  const total = pcm.length;
  if (total < sampleRate * 0.4) {
    return { loopMode: 'Off', loopStart: 0, loopEnd: total };
  }

  const startSearch = Math.floor(sampleRate * 0.15);
  const endSearch = Math.floor(total - sampleRate * 0.1);

  let bestStart = -1;
  for (let i = startSearch; i < startSearch + Math.floor(periodSamples * 3); i++) {
    if (pcm[i - 1] <= 0 && pcm[i] > 0) {
      bestStart = i;
      break;
    }
  }

  let bestEnd = -1;
  if (bestStart !== -1) {
    for (let i = endSearch; i > endSearch - Math.floor(periodSamples * 3); i--) {
      if (pcm[i - 1] <= 0 && pcm[i] > 0) {
        bestEnd = i;
        break;
      }
    }
  }

  if (bestStart !== -1 && bestEnd !== -1 && bestEnd > bestStart + 200) {
    return { loopMode: 'Forward', loopStart: bestStart, loopEnd: bestEnd };
  }

  return {
    loopMode: 'Forward',
    loopStart: Math.floor(sampleRate * 0.1),
    loopEnd: Math.floor(total * 0.9)
  };
}

// ============================================================================
// 1. DRUM SYNTHESIS ENGINE
// ============================================================================

export function generateDrumSample(params = {}, sampleRate = 44100) {
  if (params.mode === 'full' || params.model === 'advanced') {
    return generateAdvancedDrumSample(params, sampleRate);
  }
  const model = params.model || 'kick';
  const duration = Math.max(0.05, Math.min(3.0, params.duration || 0.8));
  const numSamples = Math.floor(sampleRate * duration);
  const pcm16 = new Int16Array(numSamples);

  const svf = new StateVariableFilter(sampleRate);
  let name = params.name || `${model.toUpperCase()}`;

  switch (model) {
    case 'kick': {
      const startPitch = params.startPitch || 180; // Hz
      const endPitch = params.basePitch || 48; // Hz
      const pitchDecay = params.pitchDecay || 25; // rate
      const bodyDecay = params.bodyDecay || 3.5;
      const clickLevel = params.clickLevel !== undefined ? params.clickLevel : 0.6;
      const drive = params.drive || 1.3;

      let phase = 0;
      for (let i = 0; i < numSamples; i++) {
        const t = i / sampleRate;
        const freq = endPitch + (startPitch - endPitch) * Math.exp(-t * pitchDecay);
        phase += (2.0 * Math.PI * freq) / sampleRate;

        // Body sine
        const bodyAmp = Math.exp(-t * bodyDecay);
        const body = Math.sin(phase) * bodyAmp;

        // Punchy click transient in first 10ms
        const clickAmp = Math.exp(-t * 120);
        const clickNoise = (Math.random() * 2 - 1) * clickAmp * clickLevel;

        let sample = softClip((body + clickNoise) * 1.5, drive);
        pcm16[i] = Math.round(sample * 30000);
      }
      break;
    }

    case 'snare': {
      const baseFreq = params.basePitch || 190;
      const bodyDecay = params.bodyDecay || 18;
      const noiseDecay = params.noiseDecay || 12;
      const snap = params.snap !== undefined ? params.snap : 0.7; // noise mix
      const tone = params.tone || 2800; // filter cutoff for noise snare

      let phase = 0;
      for (let i = 0; i < numSamples; i++) {
        const t = i / sampleRate;
        // Pitch drop on body
        const freq = baseFreq * Math.exp(-t * 22);
        phase += (2.0 * Math.PI * freq) / sampleRate;
        const body = Math.sin(phase) * Math.exp(-t * bodyDecay) * (1.0 - snap * 0.5);

        // Noise snap
        const white = Math.random() * 2.0 - 1.0;
        const filteredNoise = svf.process(white, tone, 2.0, 'bp');
        const noiseAmp = Math.exp(-t * noiseDecay);
        const noise = filteredNoise * noiseAmp * snap * 1.8;

        let sample = softClip((body + noise) * 1.4, 1.2);
        pcm16[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 28000);
      }
      break;
    }

    case 'hihat-closed':
    case 'hihat-open': {
      const isOpen = model === 'hihat-open';
      const decayRate = isOpen ? (params.decay || 5.0) : (params.decay || 35.0);
      const toneCutoff = params.tone || 7500;

      // 6 clustered square waves for classic metallic hat
      const freqs = [205, 305, 345, 513, 715, 840];
      const phases = [0, 0, 0, 0, 0, 0];

      for (let i = 0; i < numSamples; i++) {
        const t = i / sampleRate;
        let cluster = 0;
        for (let f = 0; f < freqs.length; f++) {
          phases[f] += freqs[f] / sampleRate;
          if (phases[f] > 1.0) phases[f] -= 1.0;
          cluster += (phases[f] < 0.5 ? 1.0 : -1.0);
        }
        cluster /= freqs.length;

        // Bandpass/Highpass filtered noise mix
        const noise = Math.random() * 2.0 - 1.0;
        const raw = cluster * 0.4 + noise * 0.8;
        const filtered = svf.process(raw, toneCutoff, 2.5, 'hp');

        const amp = Math.exp(-t * decayRate);
        const sample = softClip(filtered * amp * 1.6, 1.1);
        pcm16[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 26000);
      }
      break;
    }

    case 'clap': {
      const toneCutoff = params.tone || 1400;
      const decayRate = params.decay || 8.0;

      for (let i = 0; i < numSamples; i++) {
        const t = i / sampleRate;
        const noise = Math.random() * 2.0 - 1.0;
        const filtered = svf.process(noise, toneCutoff, 1.8, 'bp');

        // Multi-burst transient (3 micro clicks at 0ms, 12ms, 24ms, then sustained tail at 36ms)
        let amp = 0;
        if (t < 0.012) amp = Math.exp(-t * 120);
        else if (t < 0.024) amp = Math.exp(-(t - 0.012) * 110);
        else if (t < 0.036) amp = Math.exp(-(t - 0.024) * 90);
        else amp = Math.exp(-(t - 0.036) * decayRate);

        const sample = softClip(filtered * amp * 2.0, 1.2);
        pcm16[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 28000);
      }
      break;
    }

    case 'tom': {
      const baseFreq = params.basePitch || 110;
      const pitchDrop = params.pitchDrop || 2.0;
      const decay = params.decay || 5.0;

      let phase = 0;
      for (let i = 0; i < numSamples; i++) {
        const t = i / sampleRate;
        const freq = baseFreq * (1.0 + pitchDrop * Math.exp(-t * 20));
        phase += (2.0 * Math.PI * freq) / sampleRate;
        const body = Math.sin(phase) * Math.exp(-t * decay);
        const click = (Math.random() * 2 - 1) * Math.exp(-t * 80) * 0.2;

        const sample = softClip((body + click) * 1.3, 1.2);
        pcm16[i] = Math.round(sample * 29000);
      }
      break;
    }

    case 'rimshot': {
      const baseFreq = params.basePitch || 1650;
      let phase = 0;
      for (let i = 0; i < numSamples; i++) {
        const t = i / sampleRate;
        phase += (2.0 * Math.PI * baseFreq) / sampleRate;
        const ping = Math.sin(phase) * Math.exp(-t * 45);
        const click = (Math.random() * 2 - 1) * Math.exp(-t * 150) * 0.4;
        const sample = softClip((ping + click) * 1.4, 1.1);
        pcm16[i] = Math.round(sample * 27000);
      }
      break;
    }

    case 'crash': {
      const decay = params.decay || 2.0;
      const toneCutoff = params.tone || 5500;
      const freqs = [387, 432, 591, 742, 921, 1140];
      const phases = [0, 0, 0, 0, 0, 0];

      for (let i = 0; i < numSamples; i++) {
        const t = i / sampleRate;
        let cluster = 0;
        for (let f = 0; f < freqs.length; f++) {
          phases[f] += freqs[f] / sampleRate;
          if (phases[f] > 1.0) phases[f] -= 1.0;
          cluster += (phases[f] < 0.5 ? 1.0 : -1.0);
        }
        const noise = Math.random() * 2.0 - 1.0;
        const raw = cluster * 0.3 + noise * 0.9;
        const filtered = svf.process(raw, toneCutoff, 1.5, 'hp');
        const amp = Math.exp(-t * decay);
        const sample = softClip(filtered * amp * 1.5, 1.0);
        pcm16[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 26000);
      }
      break;
    }

    default:
      throw new Error(`Unknown drum synth model: ${model}`);
  }

  const wavBytes = pcm16ToWav(pcm16, sampleRate);
  return {
    wavBytes,
    name,
    baseNote: 48, // C-4
    loopMode: 'Off',
    loopStart: 0,
    loopEnd: numSamples,
    sampleRate
  };
}

export function generateAdvancedDrumSample(params = {}, sampleRate = 44100) {
  const duration = Math.max(0.05, Math.min(3.5, params.duration || 1.0));
  const numSamples = Math.floor(sampleRate * duration);
  const pcm16 = new Int16Array(numSamples);

  const svfNoise = new StateVariableFilter(sampleRate);

  const toneWave = params.toneWave || 'sine';
  const startPitch = params.startPitch !== undefined ? params.startPitch : 220;
  const basePitch = params.basePitch !== undefined ? params.basePitch : 50;
  const pitchDecay = params.pitchDecay !== undefined ? params.pitchDecay : 30;
  const toneDecay = params.toneDecay !== undefined ? params.toneDecay : 4.0;
  const toneMix = params.toneMix !== undefined ? params.toneMix : 0.8;
  const fmRatio = params.fmRatio !== undefined ? params.fmRatio : 1.5;
  const fmIndex = params.fmIndex !== undefined ? params.fmIndex : 2.0;

  const noiseType = params.noiseType || 'white';
  const noiseFilterType = params.noiseFilterType || 'bp';
  const noiseCutoff = params.noiseCutoff !== undefined ? params.noiseCutoff : 3200;
  const noiseReso = params.noiseReso !== undefined ? params.noiseReso : 1.5;
  const noiseAttack = params.noiseAttack !== undefined ? params.noiseAttack : 0.0;
  const noiseDecay = params.noiseDecay !== undefined ? params.noiseDecay : 14;
  const noiseMix = params.noiseMix !== undefined ? params.noiseMix : 0.5;

  const clickType = params.clickType || 'impulse';
  const clickLevel = params.clickLevel !== undefined ? params.clickLevel : 0.4;
  const clickPitch = params.clickPitch !== undefined ? params.clickPitch : 2500;

  const drive = params.drive !== undefined ? params.drive : 1.3;
  const snap = params.snap !== undefined ? params.snap : 0.5;
  const bodyDecay = params.bodyDecay !== undefined ? params.bodyDecay : 3.5;
  const masterVol = params.masterVol !== undefined ? params.masterVol : 0.9;
  const name = params.name || 'Custom Drum';

  const clusterFreqs = [205.3, 304.4, 369.6, 522.7, 540.0, 800.0];
  const clusterPhases = new Float32Array(6);

  let tonePhase = 0;
  let fmModPhase = 0;
  let clickPhase = 0;
  let b0 = 0, b1 = 0, b2 = 0;

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;

    // Pitch envelope
    const freq = basePitch + (startPitch - basePitch) * Math.exp(-t * pitchDecay);

    // Tone Component
    let tone = 0;
    if (toneMix > 0.001) {
      if (toneWave === 'fm') {
        fmModPhase += (2.0 * Math.PI * freq * fmRatio) / sampleRate;
        const mod = Math.sin(fmModPhase) * fmIndex * Math.exp(-t * (toneDecay * 1.5));
        tonePhase += (2.0 * Math.PI * freq) / sampleRate + mod;
        tone = Math.sin(tonePhase);
      } else if (toneWave === 'metallic') {
        let cluster = 0;
        for (let c = 0; c < 6; c++) {
          clusterPhases[c] += (clusterFreqs[c] * (freq / 200.0)) / sampleRate;
          if (clusterPhases[c] > 1.0) clusterPhases[c] -= 1.0;
          cluster += (clusterPhases[c] < 0.5 ? 1.0 : -1.0);
        }
        tone = cluster / 3.0;
      } else {
        tonePhase += (2.0 * Math.PI * freq) / sampleRate;
        tone = generateOsc(toneWave, tonePhase / (2.0 * Math.PI));
      }

      const toneEnv = Math.exp(-t * toneDecay);
      tone = tone * toneEnv * toneMix;
    }

    // Noise Component
    let noise = 0;
    if (noiseMix > 0.001) {
      let rawNoise = Math.random() * 2.0 - 1.0;
      if (noiseType === 'pink') {
        b0 = 0.99886 * b0 + rawNoise * 0.0555179;
        b1 = 0.99332 * b1 + rawNoise * 0.0750759;
        b2 = 0.96900 * b2 + rawNoise * 0.1538520;
        rawNoise = (b0 + b1 + b2 + rawNoise * 0.5362) * 0.35;
      } else if (noiseType === 'metallic') {
        let met = 0;
        for (let c = 0; c < 4; c++) {
          clusterPhases[c] += (clusterFreqs[c] * 1.8) / sampleRate;
          if (clusterPhases[c] > 1.0) clusterPhases[c] -= 1.0;
          met += (clusterPhases[c] < 0.5 ? 1.0 : -1.0);
        }
        rawNoise = met * 0.25 + rawNoise * 0.5;
      }

      const filteredNoise = svfNoise.process(rawNoise, Math.min(sampleRate * 0.45, noiseCutoff), noiseReso, noiseFilterType);
      let noiseEnv = Math.exp(-t * noiseDecay);
      if (noiseAttack > 0.001) {
        noiseEnv *= Math.min(1.0, t / noiseAttack);
      }
      noise = filteredNoise * noiseEnv * noiseMix;
    }

    // Click / Transient
    let click = 0;
    if (clickLevel > 0.001 && clickType !== 'none') {
      const clickEnv = Math.exp(-t * 140);
      if (clickType === 'impulse') {
        click = (Math.random() * 2 - 1) * clickEnv * clickLevel;
      } else if (clickType === 'pop') {
        clickPhase += (2.0 * Math.PI * clickPitch * Math.exp(-t * 200)) / sampleRate;
        click = Math.sin(clickPhase) * clickEnv * clickLevel;
      } else if (clickType === 'snap') {
        clickPhase += (2.0 * Math.PI * clickPitch) / sampleRate;
        click = (Math.sin(clickPhase) + (Math.random() * 2 - 1) * 0.5) * clickEnv * clickLevel;
      }
    }

    // Dynamics & Punch
    const punch = 1.0 + snap * Math.exp(-t * 40);
    let out = (tone + noise + click) * punch * Math.exp(-t * bodyDecay);
    out = softClip(out * 1.4, drive) * masterVol;

    pcm16[i] = Math.round(Math.max(-1, Math.min(1, out)) * 30000);
  }

  const wavBytes = pcm16ToWav(pcm16, sampleRate);
  return {
    wavBytes,
    name,
    baseNote: 48, // C-4
    loopMode: 'Off',
    loopStart: 0,
    loopEnd: numSamples,
    sampleRate
  };
}

// ============================================================================
// 2. SUBTRACTIVE SYNTHESIS ENGINE
// ============================================================================

export function generateSubtractiveSample(params = {}, sampleRate = 44100) {
  const duration = Math.max(0.2, Math.min(4.0, params.duration || 1.6));
  const numSamples = Math.floor(sampleRate * duration);
  const pcm16 = new Int16Array(numSamples);

  const baseNote = params.baseNote !== undefined ? params.baseNote : 48; // C-4
  const baseFreq = 440.0 * Math.pow(2.0, (baseNote - 69.0) / 12.0);

  const osc1Type = params.osc1Type || 'saw';
  const osc2Type = params.osc2Type || 'saw';
  const osc2Semi = params.osc2Semi || 0;
  const osc2DetuneCents = params.osc2DetuneCents || 12; // Cents
  const osc2Mix = params.osc2Mix !== undefined ? params.osc2Mix : 0.5;

  const subLevel = params.subLevel || 0.2;
  const subOctave = params.subOctave || 1; // 1 or 2 octaves down
  const noiseLevel = params.noiseLevel || 0.0;

  // Filter
  const filterType = params.filterType || 'lp';
  const cutoffStart = params.cutoff || 1800; // Hz
  const resonance = params.resonance || 3.0; // Q
  const filterEnvAmt = params.filterEnvAmt !== undefined ? params.filterEnvAmt : 0.6; // -1..1
  const filterAttack = params.filterAttack || 0.02; // s
  const filterDecay = params.filterDecay || 0.6; // s

  // Amp ADSR
  const ampAttack = params.ampAttack || 0.01;
  const ampDecay = params.ampDecay || 0.5;
  const ampSustain = params.ampSustain !== undefined ? params.ampSustain : 0.7;
  const ampRelease = params.ampRelease || 0.3;
  const drive = params.drive || 1.0;

  const osc2Freq = baseFreq * Math.pow(2.0, (osc2Semi + osc2DetuneCents / 100.0) / 12.0);
  const subFreq = baseFreq / Math.pow(2.0, subOctave);

  let phase1 = 0;
  let phase2 = 0;
  let phaseSub = 0;

  const svf = new StateVariableFilter(sampleRate);

  const releaseStart = duration - ampRelease;

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;

    // Phase advances
    phase1 += baseFreq / sampleRate;
    phase2 += osc2Freq / sampleRate;
    phaseSub += subFreq / sampleRate;

    const s1 = generateOsc(osc1Type, phase1);
    const s2 = generateOsc(osc2Type, phase2);
    const sSub = generateOsc('square', phaseSub);
    const sNoise = (Math.random() * 2 - 1) * noiseLevel;

    const raw = (s1 * (1.0 - osc2Mix) + s2 * osc2Mix + sSub * subLevel + sNoise) * 0.8;

    // Filter Envelope
    let fEnv = 0;
    if (t < filterAttack) {
      fEnv = t / filterAttack;
    } else {
      fEnv = Math.exp(-(t - filterAttack) / Math.max(0.01, filterDecay));
    }
    const currentCutoff = cutoffStart * Math.pow(2.0, fEnv * filterEnvAmt * 3.5);

    const filtered = svf.process(raw, currentCutoff, resonance, filterType);

    // Amp Envelope (ADSR)
    let aEnv = 0;
    if (t < ampAttack) {
      aEnv = t / Math.max(0.001, ampAttack);
    } else if (t < releaseStart) {
      const decT = t - ampAttack;
      aEnv = ampSustain + (1.0 - ampSustain) * Math.exp(-decT / Math.max(0.01, ampDecay));
    } else {
      const relT = t - releaseStart;
      aEnv = ampSustain * Math.exp(-relT / Math.max(0.01, ampRelease));
    }

    const outSample = softClip(filtered * aEnv * 1.5, drive);
    pcm16[i] = Math.round(Math.max(-1, Math.min(1, outSample)) * 28000);
  }

  const periodSamples = sampleRate / baseFreq;
  const loopInfo = findZeroCrossingLoop(pcm16, sampleRate, periodSamples);

  const wavBytes = pcm16ToWav(pcm16, sampleRate);
  return {
    wavBytes,
    name: params.name || 'SUBTRACTIVE SYNTH',
    baseNote,
    loopMode: ampSustain > 0.05 ? 'Forward' : 'Off',
    loopStart: loopInfo.loopStart,
    loopEnd: loopInfo.loopEnd,
    sampleRate
  };
}

// ============================================================================
// 3. MULTI-OPERATOR ADDITIVE SYNTHESIS ENGINE
// ============================================================================

export function generateAdditiveSample(params = {}, sampleRate = 44100) {
  const duration = Math.max(0.2, Math.min(4.0, params.duration || 1.8));
  const numSamples = Math.floor(sampleRate * duration);
  const pcm16 = new Int16Array(numSamples);

  const baseNote = params.baseNote !== undefined ? params.baseNote : 48; // C-4
  const baseFreq = 440.0 * Math.pow(2.0, (baseNote - 69.0) / 12.0);

  // 8 partial amplitudes (H1..H8)
  const partials = params.partials || [1.0, 0.5, 0.25, 0.15, 0.1, 0.05, 0.02, 0.01];
  const inharmonicity = params.inharmonicity || 0.0; // 0 = harmonic, >0 = metallic/bell
  const damping = params.damping !== undefined ? params.damping : 0.25; // High partial damping rate
  const ampDecay = params.decay || 1.2;
  const ampSustain = params.sustain !== undefined ? params.sustain : 0.4;

  const phases = new Float64Array(partials.length);
  const freqs = new Float64Array(partials.length);

  for (let h = 0; h < partials.length; h++) {
    const harmonicIndex = h + 1;
    // Stretch harmonics if inharmonicity is set (e.g. bells)
    const factor = inharmonicity > 0 ? Math.pow(harmonicIndex, 1.0 + inharmonicity * 0.6) : harmonicIndex;
    freqs[h] = baseFreq * factor;
  }

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    let sum = 0;
    let totalWeight = 0;

    for (let h = 0; h < partials.length; h++) {
      const ampWeight = partials[h];
      if (ampWeight <= 0.001) continue;

      phases[h] += (2.0 * Math.PI * freqs[h]) / sampleRate;
      // High partial spectral damping over time
      const hDamping = Math.exp(-t * (ampDecay + h * damping * 6.0));
      sum += Math.sin(phases[h]) * ampWeight * hDamping;
      totalWeight += ampWeight;
    }

    if (totalWeight > 0) sum /= Math.sqrt(totalWeight);

    // Global amp envelope
    const env = t < 0.01 ? (t / 0.01) : (ampSustain + (1.0 - ampSustain) * Math.exp(-(t - 0.01) / ampDecay));
    const sample = softClip(sum * env * 1.5, 1.1);
    pcm16[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 28000);
  }

  const periodSamples = sampleRate / baseFreq;
  const loopInfo = findZeroCrossingLoop(pcm16, sampleRate, periodSamples);

  const wavBytes = pcm16ToWav(pcm16, sampleRate);
  return {
    wavBytes,
    name: params.name || 'ADDITIVE SYNTH',
    baseNote,
    loopMode: ampSustain > 0.05 ? 'Forward' : 'Off',
    loopStart: loopInfo.loopStart,
    loopEnd: loopInfo.loopEnd,
    sampleRate
  };
}

// ============================================================================
// 4. 2-OPERATOR FM SYNTHESIS ENGINE
// ============================================================================

export function generateFmSample(params = {}, sampleRate = 44100) {
  const duration = Math.max(0.2, Math.min(4.0, params.duration || 1.5));
  const numSamples = Math.floor(sampleRate * duration);
  const pcm16 = new Int16Array(numSamples);

  const baseNote = params.baseNote !== undefined ? params.baseNote : 48; // C-4
  const carrierFreq = 440.0 * Math.pow(2.0, (baseNote - 69.0) / 12.0);

  const ratio = params.ratio || 1.0; // Modulator freq ratio (f_mod = carrier * ratio)
  const modFreq = carrierFreq * ratio;
  const maxModIndex = params.modIndex !== undefined ? params.modIndex : 3.5;
  const modDecay = params.modDecay || 0.8; // How fast mod index drops
  const feedback = params.feedback || 0.0; // Self-modulation feedback

  const ampAttack = params.ampAttack || 0.005;
  const ampDecay = params.ampDecay || 0.8;
  const ampSustain = params.ampSustain !== undefined ? params.ampSustain : 0.3;

  let carrierPhase = 0;
  let modPhase = 0;
  let lastModOut = 0;

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;

    // Modulator envelope
    const currentModIndex = maxModIndex * Math.exp(-t / Math.max(0.01, modDecay));

    // Modulator with feedback
    modPhase += (2.0 * Math.PI * modFreq) / sampleRate;
    const modOut = Math.sin(modPhase + lastModOut * feedback * 2.0);
    lastModOut = modOut;

    // Carrier with phase modulation
    carrierPhase += (2.0 * Math.PI * carrierFreq) / sampleRate;
    const carrier = Math.sin(carrierPhase + modOut * currentModIndex);

    // Amp envelope
    let env = 0;
    if (t < ampAttack) {
      env = t / Math.max(0.001, ampAttack);
    } else {
      env = ampSustain + (1.0 - ampSustain) * Math.exp(-(t - ampAttack) / Math.max(0.01, ampDecay));
    }

    const sample = softClip(carrier * env * 1.4, 1.1);
    pcm16[i] = Math.round(sample * 28000);
  }

  const periodSamples = sampleRate / carrierFreq;
  const loopInfo = findZeroCrossingLoop(pcm16, sampleRate, periodSamples);

  const wavBytes = pcm16ToWav(pcm16, sampleRate);
  return {
    wavBytes,
    name: params.name || 'FM SYNTH',
    baseNote,
    loopMode: ampSustain > 0.05 ? 'Forward' : 'Off',
    loopStart: loopInfo.loopStart,
    loopEnd: loopInfo.loopEnd,
    sampleRate
  };
}

// ============================================================================
// 5. BASIC 1-OPERATOR SYNTHESIS ENGINE
// ============================================================================

export function generateBasicSample(params = {}, sampleRate = 44100) {
  const duration = Math.max(0.2, Math.min(3.0, params.duration || 1.2));
  const numSamples = Math.floor(sampleRate * duration);
  const pcm16 = new Int16Array(numSamples);

  const baseNote = params.baseNote !== undefined ? params.baseNote : 48; // C-4
  const baseFreq = 440.0 * Math.pow(2.0, (baseNote - 69.0) / 12.0);

  const wave = params.wave || 'saw';
  const pulseWidth = params.pulseWidth !== undefined ? params.pulseWidth : 0.5;

  const pitchModSt = params.pitchModSt || 0; // Semitones
  const pitchModSpeed = params.pitchModSpeed || 20;

  const ampAttack = params.ampAttack || 0.005;
  const ampDecay = params.ampDecay || 0.6;
  const ampSustain = params.ampSustain !== undefined ? params.ampSustain : 0.5;

  let phase = 0;

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;

    // Pitch envelope
    const currentFreq = baseFreq * Math.pow(2.0, (pitchModSt * Math.exp(-t * pitchModSpeed)) / 12.0);
    phase += currentFreq / sampleRate;

    const osc = generateOsc(wave, phase, pulseWidth);

    // Amp envelope
    let env = 0;
    if (t < ampAttack) {
      env = t / Math.max(0.001, ampAttack);
    } else {
      env = ampSustain + (1.0 - ampSustain) * Math.exp(-(t - ampAttack) / Math.max(0.01, ampDecay));
    }

    const sample = softClip(osc * env * 1.3, 1.0);
    pcm16[i] = Math.round(sample * 27000);
  }

  const periodSamples = sampleRate / baseFreq;
  const loopInfo = findZeroCrossingLoop(pcm16, sampleRate, periodSamples);

  const wavBytes = pcm16ToWav(pcm16, sampleRate);
  return {
    wavBytes,
    name: params.name || `${wave.toUpperCase()} SYNTH`,
    baseNote,
    loopMode: ampSustain > 0.05 ? 'Forward' : 'Off',
    loopStart: loopInfo.loopStart,
    loopEnd: loopInfo.loopEnd,
    sampleRate
  };
}

// ============================================================================
// PRESET LIBRARY
// ============================================================================

export const SYNTH_PRESETS = {
  drum: [
    { id: '808-kick', name: '808 Sub Kick', model: 'kick', basePitch: 48, startPitch: 160, pitchDecay: 28, bodyDecay: 3.0, clickLevel: 0.5, drive: 1.4 },
    { id: '909-kick', name: '909 Punch Kick', model: 'kick', basePitch: 54, startPitch: 240, pitchDecay: 35, bodyDecay: 4.5, clickLevel: 0.9, drive: 1.6 },
    { id: '808-snare', name: '808 Snare', model: 'snare', basePitch: 180, bodyDecay: 22, noiseDecay: 14, snap: 0.7, tone: 2600 },
    { id: 'acoustic-snare', name: 'Tight Snare', model: 'snare', basePitch: 220, bodyDecay: 30, noiseDecay: 20, snap: 0.85, tone: 3800 },
    { id: 'closed-hat', name: 'Closed Hi-Hat', model: 'hihat-closed', decay: 38, tone: 7500 },
    { id: 'open-hat', name: 'Open Hi-Hat', model: 'hihat-open', decay: 5.5, tone: 7200 },
    { id: '808-clap', name: '808 Hand Clap', model: 'clap', tone: 1400, decay: 8.0 },
    { id: 'low-tom', name: 'Low Tom', model: 'tom', basePitch: 98, pitchDrop: 2.2, decay: 4.5 },
    { id: 'hi-tom', name: 'High Tom', model: 'tom', basePitch: 165, pitchDrop: 1.8, decay: 5.5 },
    { id: 'rimshot', name: 'Rimshot Ping', model: 'rimshot', basePitch: 1650 },
    { id: 'crash-cymbal', name: 'Crash Cymbal', model: 'crash', tone: 5500, decay: 1.8 }
  ],

  subtractive: [
    { id: 'reese-bass', name: 'Reese Bass', osc1Type: 'saw', osc2Type: 'saw', osc2DetuneCents: 18, osc2Mix: 0.5, subLevel: 0.4, cutoff: 900, resonance: 2.5, filterEnvAmt: 0.4, filterAttack: 0.05, filterDecay: 0.8, ampSustain: 0.8, drive: 1.4 },
    { id: 'acid-303', name: 'Acid 303 Saw', osc1Type: 'saw', osc2Type: 'saw', osc2Mix: 0.0, subLevel: 0.0, cutoff: 650, resonance: 6.0, filterEnvAmt: 0.9, filterAttack: 0.01, filterDecay: 0.35, ampSustain: 0.4, drive: 1.8 },
    { id: 'warm-pad', name: 'Warm Analog Pad', osc1Type: 'saw', osc2Type: 'triangle', osc2DetuneCents: 12, osc2Mix: 0.4, subLevel: 0.2, cutoff: 1400, resonance: 1.5, filterEnvAmt: 0.3, filterAttack: 0.3, filterDecay: 1.0, ampAttack: 0.2, ampSustain: 0.85, ampRelease: 0.5 },
    { id: 'vintage-brass', name: 'Vintage Brass', osc1Type: 'saw', osc2Type: 'saw', osc2DetuneCents: 8, osc2Mix: 0.5, subLevel: 0.0, cutoff: 1200, resonance: 2.2, filterEnvAmt: 0.7, filterAttack: 0.08, filterDecay: 0.6, ampAttack: 0.06, ampSustain: 0.7 },
    { id: 'synth-pluck', name: '80s Synth Pluck', osc1Type: 'square', osc2Type: 'saw', osc2DetuneCents: 10, osc2Mix: 0.4, subLevel: 0.2, cutoff: 800, resonance: 4.0, filterEnvAmt: 0.85, filterAttack: 0.005, filterDecay: 0.3, ampSustain: 0.0, drive: 1.1 }
  ],

  additive: [
    { id: 'drawbar-organ', name: 'Drawbar Organ', partials: [1.0, 0.8, 0.7, 0.9, 0.5, 0.4, 0.2, 0.1], inharmonicity: 0.0, damping: 0.05, decay: 1.5, sustain: 0.85 },
    { id: 'church-bell', name: 'Tubular Bell', partials: [1.0, 0.9, 0.7, 0.5, 0.4, 0.3, 0.2, 0.15], inharmonicity: 0.45, damping: 0.4, decay: 1.8, sustain: 0.0 },
    { id: 'electric-piano', name: 'EP Tine', partials: [1.0, 0.7, 0.1, 0.4, 0.05, 0.15, 0.02, 0.01], inharmonicity: 0.08, damping: 0.5, decay: 1.2, sustain: 0.3 },
    { id: 'gamelan-chime', name: 'Gamelan Chime', partials: [1.0, 0.8, 0.6, 0.5, 0.7, 0.4, 0.3, 0.2], inharmonicity: 0.7, damping: 0.3, decay: 1.6, sustain: 0.05 },
    { id: 'pure-sine', name: 'Harmonic Flute', partials: [1.0, 0.3, 0.1, 0.05, 0.0, 0.0, 0.0, 0.0], inharmonicity: 0.0, damping: 0.1, decay: 1.0, sustain: 0.7 }
  ],

  fm: [
    { id: 'solid-bass', name: 'Solid FM Bass', ratio: 1.0, modIndex: 4.5, modDecay: 0.35, feedback: 0.2, ampAttack: 0.005, ampDecay: 0.5, ampSustain: 0.2 },
    { id: 'fm-bell', name: 'FM Tubular Bell', ratio: 3.5, modIndex: 6.0, modDecay: 0.8, feedback: 0.1, ampAttack: 0.002, ampDecay: 1.4, ampSustain: 0.0 },
    { id: 'fm-marimba', name: 'FM Marimba', ratio: 4.0, modIndex: 5.0, modDecay: 0.15, feedback: 0.0, ampAttack: 0.002, ampDecay: 0.4, ampSustain: 0.0 },
    { id: 'dark-drone', name: 'Dark Metallic Drone', ratio: 1.414, modIndex: 3.0, modDecay: 1.5, feedback: 0.5, ampAttack: 0.1, ampDecay: 1.2, ampSustain: 0.8 },
    { id: 'fm-epiano', name: 'DX Electric Piano', ratio: 2.0, modIndex: 3.2, modDecay: 0.6, feedback: 0.15, ampAttack: 0.005, ampDecay: 1.0, ampSustain: 0.4 }
  ],

  basic: [
    { id: 'pure-sub', name: 'Pure Sine Sub', wave: 'sine', ampAttack: 0.01, ampDecay: 0.8, ampSustain: 0.85 },
    { id: 'saw-lead', name: 'Classic Saw Lead', wave: 'saw', ampAttack: 0.02, ampDecay: 0.6, ampSustain: 0.75 },
    { id: 'chip-pulse-25', name: 'Chip Pulse (25%)', wave: 'pulse', pulseWidth: 0.25, ampAttack: 0.005, ampDecay: 0.4, ampSustain: 0.6 },
    { id: 'square-pluck', name: 'Square Pluck', wave: 'square', ampAttack: 0.002, ampDecay: 0.25, ampSustain: 0.0 },
    { id: 'pitch-drop-laser', name: 'Pitch Drop Laser', wave: 'triangle', pitchModSt: 24, pitchModSpeed: 35, ampAttack: 0.002, ampDecay: 0.35, ampSustain: 0.0 }
  ]
};

// Dispatcher for any engine
export function generateSampleFromEngine(engine, params = {}, sampleRate = 44100) {
  switch (engine) {
    case 'drum':
      return generateDrumSample(params, sampleRate);
    case 'subtractive':
      return generateSubtractiveSample(params, sampleRate);
    case 'additive':
      return generateAdditiveSample(params, sampleRate);
    case 'fm':
      return generateFmSample(params, sampleRate);
    case 'basic':
      return generateBasicSample(params, sampleRate);
    case 'sfxr':
      return generateSfxrSample(params, sampleRate);
    default:
      throw new Error(`Unknown synthesis engine: ${engine}`);
  }
}

// ============================================================================
// 6. SFXR SYNTHESIS ENGINE (Retro 8-Bit Procedural Sound Generator)
// ============================================================================

export function generateSfxrSample(params = {}, sampleRate = 44100) {
  const waveType = parseInt(params.waveType, 10) || 0; // 0=Square, 1=Saw, 2=Sine, 3=Noise, 4=Triangle

  const p_base_freq = params.p_base_freq !== undefined ? params.p_base_freq : 0.3;
  const p_freq_limit = params.p_freq_limit !== undefined ? params.p_freq_limit : 0.0;
  const p_freq_ramp = params.p_freq_ramp !== undefined ? params.p_freq_ramp : 0.0;
  const p_freq_dramp = params.p_freq_dramp !== undefined ? params.p_freq_dramp : 0.0;

  const p_duty = params.p_duty !== undefined ? params.p_duty : 0.0;
  const p_duty_ramp = params.p_duty_ramp !== undefined ? params.p_duty_ramp : 0.0;

  const p_vib_strength = params.p_vib_strength !== undefined ? params.p_vib_strength : 0.0;
  const p_vib_speed = params.p_vib_speed !== undefined ? params.p_vib_speed : 0.0;

  const p_env_attack = params.p_env_attack !== undefined ? params.p_env_attack : 0.0;
  const p_env_sustain = params.p_env_sustain !== undefined ? params.p_env_sustain : 0.25;
  const p_env_decay = params.p_env_decay !== undefined ? params.p_env_decay : 0.35;
  const p_env_punch = params.p_env_punch !== undefined ? params.p_env_punch : 0.0;

  const p_lpf_resonance = params.p_lpf_resonance !== undefined ? params.p_lpf_resonance : 0.0;
  const p_lpf_freq = params.p_lpf_freq !== undefined ? params.p_lpf_freq : 1.0;
  const p_lpf_ramp = params.p_lpf_ramp !== undefined ? params.p_lpf_ramp : 0.0;
  const p_hpf_freq = params.p_hpf_freq !== undefined ? params.p_hpf_freq : 0.0;
  const p_hpf_ramp = params.p_hpf_ramp !== undefined ? params.p_hpf_ramp : 0.0;

  const p_pha_offset = params.p_pha_offset !== undefined ? params.p_pha_offset : 0.0;
  const p_pha_ramp = params.p_pha_ramp !== undefined ? params.p_pha_ramp : 0.0;

  const p_repeat_speed = params.p_repeat_speed !== undefined ? params.p_repeat_speed : 0.0;
  const p_arp_speed = params.p_arp_speed !== undefined ? params.p_arp_speed : 0.0;
  const p_arp_mod = params.p_arp_mod !== undefined ? params.p_arp_mod : 0.0;

  const attack = Math.floor(p_env_attack * p_env_attack * 80000);
  const sustain = Math.floor(p_env_sustain * p_env_sustain * 80000);
  const decay = Math.floor(p_env_decay * p_env_decay * 80000);
  const totalSamples = Math.max(800, Math.min(sampleRate * 4, attack + sustain + decay));

  let fperiod = 100.0 / (p_base_freq * p_base_freq + 0.001);
  const fmaxperiod = 100.0 / (p_freq_limit * p_freq_limit + 0.001);
  let fslide = 1.0 - Math.pow(p_freq_ramp, 3.0) * 0.01;
  let fdslide = -Math.pow(p_freq_dramp, 3.0) * 0.000001;

  let square_duty = 0.5 - p_duty * 0.5;
  let duty_ramp = -p_duty_ramp * 0.00005;

  let arp_mod = p_arp_mod >= 0 ? 1.0 - Math.pow(p_arp_mod, 2.0) * 0.9 : 1.0 + Math.pow(p_arp_mod, 2.0) * 10.0;
  let arp_time = 0;
  let arp_limit = Math.floor(Math.pow(1.0 - p_arp_speed, 2.0) * 20000 + 32);
  if (p_arp_speed === 0) arp_limit = 0;

  let fltp = 0;
  let fltdp = 0;
  let fltw = Math.pow(p_lpf_freq, 3.0) * 0.1;
  let fltw_d = 1.0 + p_lpf_ramp * 0.0001;
  let fltdmp = 5.0 / (1.0 + Math.pow(p_lpf_resonance, 2.0) * 20.0) * (0.01 + fltw);
  if (fltdmp > 0.8) fltdmp = 0.8;
  let flthp = 0;
  let flthp_d = 1.0 + p_hpf_ramp * 0.0003;

  let vib_phase = 0;
  let vib_speed = Math.pow(p_vib_speed, 2.0) * 0.01;
  let vib_amp = p_vib_strength * 0.5;

  const flangerBuffer = new Float32Array(1024);
  let flangerPos = 0;
  let fphase = Math.pow(p_pha_offset, 2.0) * 1020;
  if (p_pha_offset < 0) fphase = -fphase;
  let fdphase = Math.pow(p_pha_ramp, 2.0) * 1;
  if (p_pha_ramp < 0) fdphase = -fdphase;

  let rep_time = 0;
  let rep_limit = Math.floor(Math.pow(1.0 - p_repeat_speed, 2.0) * 20000 + 32);
  if (p_repeat_speed === 0) rep_limit = 0;

  const outFloat = new Float32Array(totalSamples);
  let phase = 0;
  let env_stage = 0;
  let env_time = 0;
  const env_length = [attack, sustain, decay];
  let env_vol = 0;

  for (let i = 0; i < totalSamples; i++) {
    if (rep_limit !== 0) {
      rep_time++;
      if (rep_time >= rep_limit) {
        rep_time = 0;
        fperiod = 100.0 / (p_base_freq * p_base_freq + 0.001);
        fslide = 1.0 - Math.pow(p_freq_ramp, 3.0) * 0.01;
        fdslide = -Math.pow(p_freq_dramp, 3.0) * 0.000001;
      }
    }

    if (arp_limit !== 0) {
      arp_time++;
      if (arp_time >= arp_limit) {
        arp_limit = 0;
        fperiod *= arp_mod;
      }
    }

    fslide += fdslide;
    fperiod *= fslide;
    if (fperiod > fmaxperiod) {
      fperiod = fmaxperiod;
      if (p_freq_limit > 0) break;
    }

    let rfperiod = fperiod;
    if (vib_amp > 0) {
      vib_phase += vib_speed;
      rfperiod = fperiod * (1.0 + Math.sin(vib_phase) * vib_amp);
    }

    let period = Math.floor(rfperiod);
    if (period < 8) period = 8;

    square_duty += duty_ramp;
    if (square_duty < 0) square_duty = 0;
    if (square_duty > 0.5) square_duty = 0.5;

    env_time++;
    if (env_time > env_length[env_stage]) {
      env_time = 0;
      env_stage++;
      if (env_stage >= 3) break;
    }

    if (env_stage === 0) {
      env_vol = env_length[0] > 0 ? env_time / env_length[0] : 1.0;
    } else if (env_stage === 1) {
      env_vol = 1.0 + Math.pow(1.0 - env_time / env_length[1], 1.0) * 2.0 * p_env_punch;
    } else if (env_stage === 2) {
      env_vol = 1.0 - env_time / env_length[2];
    }

    fphase += fdphase;
    let iphase = Math.floor(Math.abs(fphase));
    if (iphase > 1023) iphase = 1023;

    if (flthp_d !== 0) {
      flthp *= flthp_d;
      if (flthp < 0.00001) flthp = 0.00001;
      if (flthp > 0.1) flthp = 0.1;
    }

    phase++;
    let subSample = 0;
    const pFrac = (phase % period) / period;

    switch (waveType) {
      case 0: // Square
        subSample = pFrac < square_duty ? 0.5 : -0.5;
        break;
      case 1: // Sawtooth
        subSample = 1.0 - pFrac * 2.0;
        break;
      case 2: // Sine
        subSample = Math.sin(pFrac * 2.0 * Math.PI);
        break;
      case 3: // Noise
        subSample = Math.random() * 2.0 - 1.0;
        break;
      case 4: // Triangle
        subSample = pFrac < 0.5 ? (pFrac * 4.0 - 1.0) : (3.0 - pFrac * 4.0);
        break;
    }

    // Low-pass filter
    const pp = fltp;
    fltw *= fltw_d;
    if (fltw < 0.0) fltw = 0.0;
    if (fltw > 0.1) fltw = 0.1;
    if (p_lpf_freq !== 1.0) {
      fltdp += (subSample - fltp) * fltw;
      fltdp -= fltdp * fltdmp;
    } else {
      fltp = subSample;
      fltdp = 0;
    }
    fltp += fltdp;

    // High-pass filter
    flthp += (fltp - pp) * 0.1;
    flthp -= flthp * 0.005;
    let sample = fltp - flthp;

    // Flanger
    flangerBuffer[flangerPos % 1024] = sample;
    const flangerIdx = (flangerPos - iphase + 1024) % 1024;
    sample += flangerBuffer[flangerIdx];
    flangerPos++;

    outFloat[i] = sample * env_vol;
  }

  const pcm16 = new Int16Array(totalSamples);
  let maxAmp = 0.001;
  for (let i = 0; i < totalSamples; i++) {
    const a = Math.abs(outFloat[i]);
    if (a > maxAmp) maxAmp = a;
  }
  const gain = Math.min(28000, 26000 / maxAmp);
  for (let i = 0; i < totalSamples; i++) {
    pcm16[i] = Math.round(Math.max(-32767, Math.min(32767, outFloat[i] * gain)));
  }

  const name = params.name || 'SFXR Sound';
  const wavBytes = pcm16ToWav(pcm16, sampleRate);
  return {
    wavBytes,
    name,
    baseNote: 48, // C-4
    loopMode: 'Off',
    loopStart: 0,
    loopEnd: totalSamples,
    sampleRate
  };
}

export const SFXR_PRESETS = {
  coin: () => ({
    name: 'SFXR Coin',
    waveType: 0,
    p_base_freq: 0.45 + Math.random() * 0.1,
    p_freq_limit: 0.0,
    p_freq_ramp: 0.0,
    p_freq_dramp: 0.0,
    p_duty: 0.3,
    p_duty_ramp: 0.0,
    p_vib_strength: 0.0,
    p_vib_speed: 0.0,
    p_env_attack: 0.0,
    p_env_sustain: 0.06 + Math.random() * 0.04,
    p_env_punch: 0.0,
    p_env_decay: 0.2 + Math.random() * 0.15,
    p_lpf_resonance: 0.0,
    p_lpf_freq: 1.0,
    p_lpf_ramp: 0.0,
    p_hpf_freq: 0.0,
    p_hpf_ramp: 0.0,
    p_pha_offset: 0.0,
    p_pha_ramp: 0.0,
    p_repeat_speed: 0.0,
    p_arp_speed: 0.5 + Math.random() * 0.15,
    p_arp_mod: 0.6 + Math.random() * 0.2
  }),
  laser: () => ({
    name: 'SFXR Laser',
    waveType: Math.random() < 0.5 ? 0 : 1,
    p_base_freq: 0.55 + Math.random() * 0.35,
    p_freq_limit: 0.15,
    p_freq_ramp: -0.35 - Math.random() * 0.25,
    p_freq_dramp: 0.0,
    p_duty: Math.random() * 0.5,
    p_duty_ramp: 0.0,
    p_vib_strength: 0.0,
    p_vib_speed: 0.0,
    p_env_attack: 0.0,
    p_env_sustain: 0.08 + Math.random() * 0.08,
    p_env_punch: 0.0,
    p_env_decay: 0.12 + Math.random() * 0.1,
    p_lpf_resonance: 0.0,
    p_lpf_freq: 1.0,
    p_lpf_ramp: 0.0,
    p_hpf_freq: 0.0,
    p_hpf_ramp: 0.0,
    p_pha_offset: 0.0,
    p_pha_ramp: 0.0,
    p_repeat_speed: 0.0,
    p_arp_speed: 0.0,
    p_arp_mod: 0.0
  }),
  explosion: () => ({
    name: 'SFXR Explosion',
    waveType: 3,
    p_base_freq: 0.15 + Math.random() * 0.2,
    p_freq_limit: 0.0,
    p_freq_ramp: -0.1 + Math.random() * 0.2,
    p_freq_dramp: 0.0,
    p_duty: 0.0,
    p_duty_ramp: 0.0,
    p_vib_strength: 0.0,
    p_vib_speed: 0.0,
    p_env_attack: 0.0,
    p_env_sustain: 0.12 + Math.random() * 0.15,
    p_env_punch: 0.4 + Math.random() * 0.4,
    p_env_decay: 0.35 + Math.random() * 0.35,
    p_lpf_resonance: 0.0,
    p_lpf_freq: 0.5 + Math.random() * 0.4,
    p_lpf_ramp: -0.25,
    p_hpf_freq: 0.0,
    p_hpf_ramp: 0.0,
    p_pha_offset: 0.0,
    p_pha_ramp: 0.0,
    p_repeat_speed: 0.0,
    p_arp_speed: 0.0,
    p_arp_mod: 0.0
  }),
  powerup: () => ({
    name: 'SFXR Powerup',
    waveType: Math.random() < 0.5 ? 0 : 4,
    p_base_freq: 0.22 + Math.random() * 0.25,
    p_freq_limit: 0.0,
    p_freq_ramp: 0.32 + Math.random() * 0.28,
    p_freq_dramp: 0.0,
    p_duty: 0.2,
    p_duty_ramp: 0.0,
    p_vib_strength: 0.0,
    p_vib_speed: 0.0,
    p_env_attack: 0.0,
    p_env_sustain: 0.18 + Math.random() * 0.15,
    p_env_punch: 0.0,
    p_env_decay: 0.15 + Math.random() * 0.25,
    p_lpf_resonance: 0.0,
    p_lpf_freq: 1.0,
    p_lpf_ramp: 0.0,
    p_hpf_freq: 0.0,
    p_hpf_ramp: 0.0,
    p_pha_offset: 0.0,
    p_pha_ramp: 0.0,
    p_repeat_speed: 0.0,
    p_arp_speed: 0.0,
    p_arp_mod: 0.0
  }),
  hit: () => ({
    name: 'SFXR Hit',
    waveType: Math.random() < 0.5 ? 3 : 0,
    p_base_freq: 0.45 + Math.random() * 0.3,
    p_freq_limit: 0.0,
    p_freq_ramp: -0.38 - Math.random() * 0.25,
    p_freq_dramp: 0.0,
    p_duty: 0.1,
    p_duty_ramp: 0.0,
    p_vib_strength: 0.0,
    p_vib_speed: 0.0,
    p_env_attack: 0.0,
    p_env_sustain: 0.05 + Math.random() * 0.05,
    p_env_punch: 0.2,
    p_env_decay: 0.08 + Math.random() * 0.12,
    p_lpf_resonance: 0.0,
    p_lpf_freq: 1.0,
    p_lpf_ramp: 0.0,
    p_hpf_freq: 0.0,
    p_hpf_ramp: 0.0,
    p_pha_offset: 0.0,
    p_pha_ramp: 0.0,
    p_repeat_speed: 0.0,
    p_arp_speed: 0.0,
    p_arp_mod: 0.0
  }),
  jump: () => ({
    name: 'SFXR Jump',
    waveType: 0,
    p_base_freq: 0.32 + Math.random() * 0.25,
    p_freq_limit: 0.0,
    p_freq_ramp: 0.25 + Math.random() * 0.2,
    p_freq_dramp: 0.0,
    p_duty: 0.3,
    p_duty_ramp: 0.0,
    p_vib_strength: 0.0,
    p_vib_speed: 0.0,
    p_env_attack: 0.0,
    p_env_sustain: 0.1 + Math.random() * 0.1,
    p_env_punch: 0.0,
    p_env_decay: 0.15 + Math.random() * 0.15,
    p_lpf_resonance: 0.0,
    p_lpf_freq: 1.0,
    p_lpf_ramp: 0.0,
    p_hpf_freq: 0.0,
    p_hpf_ramp: 0.0,
    p_pha_offset: 0.0,
    p_pha_ramp: 0.0,
    p_repeat_speed: 0.0,
    p_arp_speed: 0.0,
    p_arp_mod: 0.0
  }),
  blip: () => ({
    name: 'SFXR Blip',
    waveType: Math.random() < 0.5 ? 0 : 2,
    p_base_freq: 0.35 + Math.random() * 0.35,
    p_freq_limit: 0.0,
    p_freq_ramp: 0.0,
    p_freq_dramp: 0.0,
    p_duty: 0.2,
    p_duty_ramp: 0.0,
    p_vib_strength: 0.0,
    p_vib_speed: 0.0,
    p_env_attack: 0.0,
    p_env_sustain: 0.05 + Math.random() * 0.05,
    p_env_punch: 0.0,
    p_env_decay: 0.06 + Math.random() * 0.06,
    p_lpf_resonance: 0.0,
    p_lpf_freq: 1.0,
    p_lpf_ramp: 0.0,
    p_hpf_freq: 0.0,
    p_hpf_ramp: 0.0,
    p_pha_offset: 0.0,
    p_pha_ramp: 0.0,
    p_repeat_speed: 0.0,
    p_arp_speed: 0.0,
    p_arp_mod: 0.0
  }),
  random: () => ({
    name: 'SFXR Random',
    waveType: Math.floor(Math.random() * 5),
    p_base_freq: Math.random() * 0.7 + 0.1,
    p_freq_limit: Math.random() < 0.5 ? Math.random() * 0.2 : 0.0,
    p_freq_ramp: (Math.random() * 2 - 1) * 0.5,
    p_freq_dramp: 0.0,
    p_duty: Math.random() * 0.8,
    p_duty_ramp: (Math.random() * 2 - 1) * 0.4,
    p_vib_strength: Math.random() < 0.35 ? Math.random() * 0.6 : 0.0,
    p_vib_speed: Math.random() * 0.8,
    p_env_attack: Math.random() < 0.3 ? Math.random() * 0.2 : 0.0,
    p_env_sustain: Math.random() * 0.35,
    p_env_punch: Math.random() < 0.4 ? Math.random() * 0.6 : 0.0,
    p_env_decay: 0.1 + Math.random() * 0.4,
    p_lpf_resonance: Math.random() < 0.4 ? Math.random() * 0.6 : 0.0,
    p_lpf_freq: Math.random() < 0.5 ? 0.4 + Math.random() * 0.6 : 1.0,
    p_lpf_ramp: (Math.random() * 2 - 1) * 0.4,
    p_hpf_freq: Math.random() < 0.3 ? Math.random() * 0.3 : 0.0,
    p_hpf_ramp: 0.0,
    p_pha_offset: Math.random() < 0.3 ? Math.random() * 0.5 : 0.0,
    p_pha_ramp: 0.0,
    p_repeat_speed: Math.random() < 0.2 ? Math.random() * 0.6 : 0.0,
    p_arp_speed: Math.random() < 0.3 ? Math.random() * 0.6 : 0.0,
    p_arp_mod: (Math.random() * 2 - 1) * 0.8
  })
};

// Backward compatibility helper
export function generateSynthSample(type = '808-bass', sampleRate = 44100) {
  switch (type) {
    case '808-bass':
      return generateDrumSample({ model: 'kick', basePitch: 48, startPitch: 150, pitchDecay: 25, bodyDecay: 3.0, name: '808 BASS' }, sampleRate);
    case 'saw-lead':
      return generateSubtractiveSample({ osc1Type: 'saw', osc2Type: 'saw', osc2Mix: 0.0, cutoff: 4000, ampSustain: 0.8, name: 'SAW LEAD' }, sampleRate);
    case 'square-pluck':
      return generateBasicSample({ wave: 'square', ampDecay: 0.3, ampSustain: 0.0, name: 'SQUARE PLUCK' }, sampleRate);
    case 'chip-pulse':
      return generateBasicSample({ wave: 'pulse', pulseWidth: 0.25, ampDecay: 0.4, ampSustain: 0.5, name: 'CHIP PULSE' }, sampleRate);
    case 'noise-snare':
      return generateDrumSample({ model: 'snare', basePitch: 180, bodyDecay: 20, noiseDecay: 12, snap: 0.7, name: 'NOISE SNARE' }, sampleRate);
    case 'hi-hat':
      return generateDrumSample({ model: 'hihat-closed', decay: 35, name: 'HI-HAT' }, sampleRate);
    default:
      return generateBasicSample({ wave: 'saw', name: type.toUpperCase() }, sampleRate);
  }
}
