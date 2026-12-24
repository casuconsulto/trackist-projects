// vendored copy — do not edit. source: renoise-tracker/js/interop/wav-helper.js
// (trackist frontend repo), copied 2026-12-24 by tools/refresh-vendor.sh.
// source sha256: f5e4aba0dc4770e717725f7164dfaf94b3b1e1559e2e1ec3a2b3e4f66f205f43
// drift from the frontend engine is a bug: re-run
// tools/refresh-vendor.sh and the tests, commit the result.
// --- vendored body begins ---
// Creates standard RIFF/WAVE audio byte arrays from raw PCM data

export function pcm8ToWav(int8Array, sampleRate = 22050) {
  const numSamples = int8Array.length;
  const headerSize = 44;
  const totalSize = headerSize + numSamples;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // "RIFF"
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, totalSize - 8, true);
  // "WAVE"
  out.set([0x57, 0x41, 0x56, 0x45], 8);
  // "fmt "
  out.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true); // subchunk1 size
  view.setUint16(20, 1, true);  // audio format 1 = PCM
  view.setUint16(22, 1, true);  // num channels = 1 (mono)
  view.setUint32(24, sampleRate, true); // sample rate
  view.setUint32(28, sampleRate * 1, true); // byte rate (sampleRate * numChannels * bitsPerSample/8)
  view.setUint16(32, 1, true);  // block align
  view.setUint16(34, 8, true);  // bits per sample
  // "data"
  out.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, numSamples, true);

  // Convert 8-bit signed to 8-bit unsigned (WAV standard for 8-bit is unsigned)
  for (let i = 0; i < numSamples; i++) {
    const val = int8Array[i];
    // If input is signed (-128..127), convert to 0..255
    const uval = typeof val === 'number' ? (val + 128) & 0xFF : 128;
    out[headerSize + i] = uval;
  }

  return out;
}

export function pcm16ToWav(int16Array, sampleRate = 44100) {
  const numSamples = int16Array.length;
  const dataSize = numSamples * 2;
  const headerSize = 44;
  const totalSize = headerSize + dataSize;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // "RIFF"
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, totalSize - 8, true);
  // "WAVE"
  out.set([0x57, 0x41, 0x56, 0x45], 8);
  // "fmt "
  out.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  // "data"
  out.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < numSamples; i++) {
    view.setInt16(headerSize + i * 2, int16Array[i], true);
  }

  return out;
}

// ---- sample format detection + guarded WAV parsing ----
// Renoise .xrns samples are usually FLAC (demo.xrns pad is
// Juno12.wav.flac); feeding those bytes to a WAV chunk walk
// produced garbage PCM and decodeAudioData never ran. Every
// read below is bounds-checked: corrupt/odd samples return
// empty PCM + a named `error`/`warning`, never a raw DataView
// RangeError, so callers can skip the sample and keep the song.

export function detectAudioFormat(bytes) {
  if (!bytes || bytes.length < 4) return 'unknown';
  const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (tag === 'RIFF' && bytes.length >= 12 &&
      String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'WAVE') return 'wav';
  if (tag === 'fLaC') return 'flac';
  if (tag === 'OggS') return 'ogg';
  if (tag.startsWith('ID3') || (bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0)) return 'mp3';
  return 'unknown';
}

const emptyPcm = (error, extra = {}) => ({
  pcm8: new Int8Array(0), pcm16: new Int16Array(0), channelData: [],
  sampleRate: 22050, bitsPerSample: 8, channels: 1, format: 'wav', error, ...extra,
});

export function wavToPcm(wavBytes) {
  if (!wavBytes || wavBytes.length === 0) return emptyPcm('empty sample data');
  const bytes = wavBytes instanceof Uint8Array ? wavBytes : new Uint8Array(wavBytes);
  const format = detectAudioFormat(bytes);
  if (format !== 'wav') {
    return emptyPcm(`not a WAV sample (${format})`, { format });
  }
  if (bytes.length < 44) return emptyPcm('truncated WAV header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  let fmt = null;
  let dataOffset = -1;
  let dataSize = 0;
  let warning = null;
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const chunkId = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const chunkSize = view.getUint32(pos + 4, true);
    const bodyStart = pos + 8;
    const bodyAvail = bytes.length - bodyStart;
    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || bodyAvail < 16) return emptyPcm('truncated WAV fmt chunk');
      let audioFormat = view.getUint16(bodyStart, true);
      const channels = view.getUint16(bodyStart + 2, true);
      const sampleRate = view.getUint32(bodyStart + 4, true);
      const bitsPerSample = view.getUint16(bodyStart + 14, true);
      // WAVE_FORMAT_EXTENSIBLE: real format is the SubFormat GUID head
      if (audioFormat === 0xFFFE && chunkSize >= 40 && bodyAvail >= 40) {
        audioFormat = view.getUint16(bodyStart + 24, true);
      }
      fmt = { audioFormat, channels, sampleRate, bitsPerSample };
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, bodyAvail);
      if (chunkSize > bodyAvail) {
        warning = `WAV data chunk declares ${chunkSize} bytes, file has ${bodyAvail}; clamped`;
      }
      if (fmt) break;
      // data before fmt (rare): keep walking to find fmt
    }
    // RIFF chunks are word-aligned: odd sizes carry one pad byte.
    // A chunk claiming past EOF (and not data, handled above)
    // means the walk cannot continue safely.
    const advance = 8 + chunkSize + (chunkSize & 1);
    if (chunkSize > bodyAvail || pos + advance <= pos) {
      warning = warning || `WAV chunk "${chunkId}" at ${pos} declares ${chunkSize} bytes past end of file`;
      break;
    }
    pos += advance;
  }

  if (!fmt) return emptyPcm('WAV sample has no fmt chunk', { warning });
  if (dataOffset === -1) return emptyPcm('WAV sample has no data chunk', { warning });
  const { audioFormat, channels, sampleRate, bitsPerSample } = fmt;
  if (channels < 1 || channels > 8) return emptyPcm(`unsupported WAV channel count ${channels}`);
  if (sampleRate < 1000 || sampleRate > 768000) return emptyPcm(`unsupported WAV sample rate ${sampleRate}`);
  const isFloat = audioFormat === 3;
  if (audioFormat !== 1 && !isFloat) {
    return emptyPcm(`unsupported WAV encoding ${audioFormat} (not PCM/float)`);
  }
  const validBits = isFloat ? [32, 64] : [8, 16, 24, 32];
  if (!validBits.includes(bitsPerSample)) {
    return emptyPcm(`unsupported WAV bit depth ${bitsPerSample}`);
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameSize = bytesPerSample * channels;
  const frames = Math.floor(dataSize / frameSize);
  const channelData = Array.from({ length: channels }, () => new Float32Array(frames));
  const readSample = (offset) => {
    if (isFloat) {
      const v = bitsPerSample === 32 ? view.getFloat32(offset, true) : view.getFloat64(offset, true);
      return Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
    }
    switch (bitsPerSample) {
      case 8: return (bytes[offset] - 128) / 128;
      case 16: return view.getInt16(offset, true) / 32768;
      case 24: {
        let v = bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
        if (v & 0x800000) v -= 0x1000000;
        return v / 8388608;
      }
      case 32: return view.getInt32(offset, true) / 2147483648;
      default: return 0;
    }
  };
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) {
      channelData[c][f] = readSample(dataOffset + f * frameSize + c * bytesPerSample);
    }
  }
  // Mono pcm16/pcm8 stay bit-exact for the tracker exporters;
  // multi-channel downmixes for them, channelData keeps stereo.
  const pcm16 = new Int16Array(frames);
  const pcm8 = new Int8Array(frames);
  for (let f = 0; f < frames; f++) {
    if (channels === 1 && bitsPerSample === 16 && !isFloat) {
      pcm16[f] = view.getInt16(dataOffset + f * 2, true);
    } else if (channels === 1 && bitsPerSample === 8 && !isFloat) {
      pcm16[f] = (bytes[dataOffset + f] - 128) << 8;
    } else {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += channelData[c][f];
      pcm16[f] = Math.max(-32768, Math.min(32767, Math.round((sum / channels) * 32768)));
    }
    pcm8[f] = pcm16[f] >> 8;
  }
  return { pcm8, pcm16, channelData, sampleRate, bitsPerSample, channels, format: 'wav', warning };
}

// Decode one sample to an AudioBuffer. WAV takes the direct PCM
// path (bit-exact loop lengths/rates); FLAC/OGG/MP3 (the usual
// .xrns sample formats) go through decodeAudioData. Throws a
// named error naming the sample when neither works, so the
// caller can skip that sample and keep the song loaded.
export async function decodeSampleToBuffer(sample, ctx) {
  const name = sample?.name || 'sample';
  const data = sample?.data;
  if (!data || data.length === 0) throw new Error(`sample "${name}" has no audio data`);
  const format = detectAudioFormat(data);
  if (format === 'wav') {
    const r = wavToPcm(data);
    if (r.pcm16.length > 0 && r.sampleRate >= 3000 && r.sampleRate <= 384000) {
      const buffer = ctx.createBuffer(Math.max(1, r.channels), r.pcm16.length, r.sampleRate);
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        const ch = buffer.getChannelData(c);
        const src = r.channelData[c] || r.channelData[0];
        if (src) ch.set(src.subarray(0, ch.length));
      }
      return { buffer, sampleRate: r.sampleRate, format, warning: r.warning || null };
    }
    // fall through: decodeAudioData may handle encodings we don't
  }
  try {
    const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const buffer = await ctx.decodeAudioData(copy);
    return { buffer, sampleRate: buffer.sampleRate, format };
  } catch (e) {
    throw new Error(`could not decode sample "${name}" (${format}): unsupported or corrupt audio data`);
  }
}
