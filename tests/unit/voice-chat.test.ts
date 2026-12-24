import { describe, expect, it } from 'vitest';
import {
  decodePcm16Base64,
  downsamplePcm,
  encodePcm16Base64,
  VOICE_SAMPLE_RATE,
} from '../../apps/web/src/collaboration/voice-chat';

describe('voice chat audio helpers', () => {
  it('downsamples 48 kHz mic input to 16 kHz with a third of the samples', () => {
    const input = new Float32Array(4800);
    for (let i = 0; i < input.length; i++) input[i] = Math.sin((i / 48000) * Math.PI * 2 * 440) * 0.5;
    const out = downsamplePcm(input, 48000, VOICE_SAMPLE_RATE);
    expect(out.length).toBe(1600);
    expect(out.some((v) => Math.abs(v) > 0.1)).toBe(true);
  });

  it('round-trips PCM16 samples through base64', () => {
    const samples = new Float32Array([0, 0.5, -0.5, 0.99, -0.99, 0.001, -0.001]);
    const encoded = encodePcm16Base64(samples);
    const decoded = decodePcm16Base64(encoded);
    expect(decoded.length).toBe(samples.length);
    for (let i = 0; i < samples.length; i++) {
      expect(Math.abs(decoded[i]! - samples[i]!)).toBeLessThan(0.001);
    }
  });

  it('handles empty input safely', () => {
    expect(downsamplePcm(new Float32Array(0), 48000, 16000).length).toBe(0);
    expect(decodePcm16Base64(encodePcm16Base64(new Float32Array(0))).length).toBe(0);
  });
});
