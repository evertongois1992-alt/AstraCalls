// AstraCalls consumes one 960-sample (60 ms) 16 kHz PCM frame per tick.
// Gemini supplies 24 kHz output; GPT-Live is configured for 16 kHz to match the phone media path.
export const FRAME_MS = 60;
export const FRAME_BYTES = 1920;
export class PcmPlayout {
  constructor({ inputRate = 24000, minStartFrames = 2 } = {}) {
    if (![16000, 24000].includes(inputRate)) throw new Error("Unsupported PCM input rate.");
    this.inputRate = inputRate;
    this.minStartBytes = FRAME_BYTES * Math.max(1, Number(minStartFrames) || 1);
    this.queue = Buffer.alloc(0);
    this.carry = Buffer.alloc(0);
    this.playing = false;
    this.finished = false;
    this.stats = { inputBytes: 0, sentFrames: 0, underruns: 0, interruptions: 0, peakQueuedBytes: 0 };
  }
  push(input) {
    if (!input.length) return;
    this.finished = false;
    this.stats.inputBytes += input.length;
    if (this.inputRate === 16000) {
      const src = Buffer.concat([this.carry, input]);
      const evenLength = src.length - (src.length % 2);
      this.carry = Buffer.from(src.subarray(evenLength));
      if (evenLength) this.queue = Buffer.concat([this.queue, src.subarray(0, evenLength)]);
    } else {
      // Convert continuous 24 kHz little-endian PCM to 16 kHz in 3:2 groups.
      const src = Buffer.concat([this.carry, input]);
      const groups = Math.floor(src.length / 6);
      const out = Buffer.alloc(groups * 4);
      for (let i = 0; i < groups; i++) {
        const a = src.readInt16LE(i * 6), b = src.readInt16LE(i * 6 + 2), c = src.readInt16LE(i * 6 + 4);
        out.writeInt16LE(a, i * 4);
        out.writeInt16LE(Math.round((b + c) / 2), i * 4 + 2);
      }
      this.carry = Buffer.from(src.subarray(groups * 6));
      this.queue = Buffer.concat([this.queue, out]);
    }
    this.stats.peakQueuedBytes = Math.max(this.stats.peakQueuedBytes, this.queue.length);
  }
  finish() {
    if (this.inputRate === 24000 && this.carry.length >= 2) {
      const tail = Buffer.alloc(2);
      tail.writeInt16LE(this.carry.readInt16LE(0));
      this.queue = Buffer.concat([this.queue, tail]);
    } else if (this.inputRate === 16000 && this.carry.length) {
      this.queue = Buffer.concat([this.queue, Buffer.alloc(1)]);
    }
    this.carry = Buffer.alloc(0);
    this.finished = true;
  }
  interrupt() {
    this.queue = Buffer.alloc(0);
    this.carry = Buffer.alloc(0);
    this.playing = false;
    this.finished = false;
    this.stats.interruptions++;
  }
  nextFrame() {
    if (!this.playing) {
      if (this.queue.length < this.minStartBytes && !(this.finished && this.queue.length)) return null;
      this.playing = true;
    }
    if (this.queue.length < FRAME_BYTES && !this.finished) {
      this.playing = false;
      this.stats.underruns++;
      return null;
    }
    if (!this.queue.length) { this.playing = false; return null; }
    const frame = Buffer.alloc(FRAME_BYTES);
    const count = Math.min(FRAME_BYTES, this.queue.length);
    this.queue.copy(frame, 0, 0, count);
    this.queue = this.queue.subarray(count);
    this.stats.sentFrames++;
    if (!this.queue.length && this.finished) this.playing = false;
    return frame;
  }
}
