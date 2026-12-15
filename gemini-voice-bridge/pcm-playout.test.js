import test from "node:test";
import assert from "node:assert/strict";
import { PcmPlayout, FRAME_BYTES } from "./pcm-playout.js";
test("one second of burst audio is paced without losing samples",()=>{
  const q = new PcmPlayout();
  const input = Buffer.alloc(48000);
  for(let i=0;i<input.length;i+=2) input.writeInt16LE(1234,i);
  q.push(input); q.finish();
  const chunks=[];
  let frame; while((frame=q.nextFrame())!==null){assert.equal(frame.length,FRAME_BYTES);chunks.push(frame);}
  assert.equal(chunks.length,17);
  const output=Buffer.concat(chunks);
  for(let i=0;i<32000;i+=2) assert.equal(output.readInt16LE(i),1234);
  assert.equal(output.readInt16LE(32000),0);
});
test("resampling preserves data across fragmented boundaries",()=>{
  const input=Buffer.alloc(14400);for(let i=0;i<input.length;i+=2)input.writeInt16LE((i%5000)-2500,i);
  const a=new PcmPlayout(),b=new PcmPlayout();
  a.push(input); b.push(input.subarray(0,5));b.push(input.subarray(5,117));b.push(input.subarray(117));
  a.finish();b.finish();assert.deepEqual(a.queue,b.queue);
});
test("prebuffer, underrun and final partial frame",()=>{
  const q=new PcmPlayout();
  q.push(Buffer.alloc(2880));assert.equal(q.nextFrame(),null);
  q.push(Buffer.alloc(2880));assert.equal(q.nextFrame().length,FRAME_BYTES);
  assert.equal(q.nextFrame().length,FRAME_BYTES);
  assert.equal(q.nextFrame(),null);assert.equal(q.stats.underruns,1);
  q.push(Buffer.alloc(600));q.finish();assert.equal(q.nextFrame().length,FRAME_BYTES);assert.equal(q.nextFrame(),null);
});
test("interruption discards queued speech before next response",()=>{
  const q=new PcmPlayout();q.push(Buffer.alloc(48000,7));q.nextFrame();q.interrupt();
  assert.equal(q.queue.length,0);assert.equal(q.nextFrame(),null);
  q.push(Buffer.alloc(2880));q.finish();assert.equal(q.nextFrame().length,FRAME_BYTES);assert.equal(q.nextFrame(),null);
});

test("16 kHz GPT-Live audio passes through without resampling",()=>{
  const q = new PcmPlayout({ inputRate: 16000, minStartFrames: 1 });
  const input = Buffer.alloc(1920);
  for (let i=0;i<input.length;i+=2) input.writeInt16LE(2345,i);
  q.push(input);
  assert.deepEqual(q.nextFrame(), input);
  assert.equal(q.nextFrame(), null);
});
test("16 kHz mode can start after one frame while Gemini keeps its two-frame prebuffer",()=>{
  const fast = new PcmPlayout({ inputRate: 16000, minStartFrames: 1 });
  const standard = new PcmPlayout();
  fast.push(Buffer.alloc(FRAME_BYTES));
  standard.push(Buffer.alloc(FRAME_BYTES));
  assert.equal(fast.nextFrame().length, FRAME_BYTES);
  assert.equal(standard.nextFrame(), null);
});
