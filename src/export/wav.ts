// A WAV file: 16-bit PCM, the plainest sound file there is. Pure.

/** The samples (-1..1, one array per channel) as the bytes of a .wav file. */
export function encodeWav(channels: Float32Array[], sampleRate: number): Uint8Array<ArrayBuffer> {
  const count = channels.length;
  const frames = channels[0].length;
  const bytes = frames * count * 2;
  const out = new DataView(new ArrayBuffer(44 + bytes));
  const text = (at: number, s: string): void => {
    for (let i = 0; i < s.length; i++) out.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, "RIFF");
  out.setUint32(4, 36 + bytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  out.setUint32(16, 16, true); // length of this chunk
  out.setUint16(20, 1, true); // PCM
  out.setUint16(22, count, true);
  out.setUint32(24, sampleRate, true);
  out.setUint32(28, sampleRate * count * 2, true); // bytes a second
  out.setUint16(32, count * 2, true); // bytes a frame
  out.setUint16(34, 16, true); // bits a sample
  text(36, "data");
  out.setUint32(40, bytes, true);
  let at = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < count; c++) {
      // Anything over full scale is cut off flat rather than wrapping round
      const v = Math.max(-1, Math.min(1, channels[c][i]));
      out.setInt16(at, Math.round(v < 0 ? v * 32768 : v * 32767), true);
      at += 2;
    }
  }
  return new Uint8Array(out.buffer);
}
