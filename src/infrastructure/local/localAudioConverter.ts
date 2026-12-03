import { OmniError } from '../../core/errors';
import type { ConversionOptions } from '../../domain/entities/job';

/**
 * Encodes multi-channel float PCM audio buffers to standard 16-bit uncompressed WAV.
 */
export function encodeWavFromChannels(
  channels: Float32Array[],
  sampleRate: number,
): Uint8Array {
  const numChannels = channels.length;
  const numFrames = channels[0]?.length ?? 0;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = numFrames * blockAlign;

  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, channels[ch][i] ?? 0));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return new Uint8Array(buffer);
}

/**
 * Linear PCM resampler fallback when OfflineAudioContext is unavailable.
 */
export function resampleChannelsLinear(
  channels: Float32Array[],
  fromRate: number,
  toRate: number,
): Float32Array[] {
  if (fromRate === toRate || fromRate <= 0 || toRate <= 0) return channels;
  const ratio = fromRate / toRate;
  const srcLen = channels[0]?.length ?? 0;
  const dstLen = Math.max(1, Math.round(srcLen / ratio));
  return channels.map((src) => {
    const out = new Float32Array(dstLen);
    for (let i = 0; i < dstLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = src[idx] ?? 0;
      const s1 = src[Math.min(srcLen - 1, idx + 1)] ?? s0;
      out[i] = s0 + (s1 - s0) * frac;
    }
    return out;
  });
}

/**
 * Decodes browser/iOS-supported audio (MP3, FLAC, ALAC, M4A, AAC, WAV) via WebAudio
 * and outputs lossless 16-bit WAV locally with TRUE sample-rate resampling (never changes speed/pitch!).
 */
export async function convertAudioLocally(
  inputBlob: Blob,
  targetFormat: string,
  options: ConversionOptions,
): Promise<{ blob: Blob; mime: string }> {
  if (targetFormat !== 'wav') {
    throw new OmniError('AUDIO_TARGET_UNSUPPORTED', `Local audio encoder supports WAV output (requested: ${targetFormat}).`);
  }

  const AudioCtx =
    typeof window !== 'undefined'
      ? (window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;

  if (!AudioCtx) {
    throw new OmniError('AUDIO_CONTEXT_UNAVAILABLE', 'Web Audio API is unavailable in this environment.');
  }

  const ctx = new AudioCtx();
  try {
    const arrayBuf = await inputBlob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
    const targetRate = options.sampleRate && options.sampleRate > 0 ? options.sampleRate : decoded.sampleRate;

    let finalBuffer: AudioBuffer = decoded;
    if (
      targetRate !== decoded.sampleRate &&
      typeof window !== 'undefined' &&
      typeof window.OfflineAudioContext === 'function'
    ) {
      const targetFrames = Math.max(1, Math.ceil(decoded.duration * targetRate));
      const offline = new window.OfflineAudioContext(decoded.numberOfChannels, targetFrames, targetRate);
      const srcNode = offline.createBufferSource();
      srcNode.buffer = decoded;
      srcNode.connect(offline.destination);
      srcNode.start(0);
      finalBuffer = await offline.startRendering();
    }

    let channels: Float32Array[] = [];
    for (let c = 0; c < finalBuffer.numberOfChannels; c++) {
      channels.push(finalBuffer.getChannelData(c));
    }
    if (finalBuffer.sampleRate !== targetRate) {
      channels = resampleChannelsLinear(channels, finalBuffer.sampleRate, targetRate);
    }

    const wavBytes = encodeWavFromChannels(channels, targetRate);
    const copy = new Uint8Array(wavBytes.byteLength);
    copy.set(wavBytes);
    return { blob: new Blob([copy], { type: 'audio/wav' }), mime: 'audio/wav' };
  } finally {
    await ctx.close().catch(() => {});
  }
}
