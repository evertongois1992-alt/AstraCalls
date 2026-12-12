// AstraCalls consumes one 960-sample (60 ms) 16 kHz PCM frame per tick.
// Its capture buffer keeps only four frames; do not send generated audio in bursts.
export const FRAME_MS = 60;
export const FRAME_BYTES = 1920;
export class PcmPlayout {
  constructor() {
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
    const src = Buffer.concat([this.carry, input]);
    // Convert continuous 24 kHz little-endian PCM to 16 kHz in 3:2 groups.
    const groups = Math.floor(src.length / 6);
    const out = Buffer.alloc(groups * 4);
    for (let i = 0; i < groups; i++) {
      const a = src.readInt16LE(i*6), b = src.readInt16LE(i*6+2), c = src.readInt16LE(i*6+4);
      out.writeInt16LE(a, i*4);
      out.writeInt16LE(Math.round((b+c)/2), i*4+2);
    }
    this.carry = Buffer.from(src.subarray(groups*6));
    this.queue = Buffer.concat([this.queue, out]);
    this.stats.peakQueuedBytes = Math.max(this.stats.peakQueuedBytes, this.queue.length);
  }
  finish() {
    if (this.carry.length >= 2) {
      const tail = Buffer.alloc(2);
      tail.writeInt16LE(this.carry.readInt16LE(0));
      this.queue = Buffer.concat([this.queue, tail]);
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
      if (this.queue.length < 2 * FRAME_BYTES && !(this.finished && this.queue.length)) return null;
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
