/**
 * 零外部依赖服务端 WAV 提示音合成模块
 * 预合成标准 16-bit 单声道 22050Hz PCM RIFF/WAVE Buffer，
 * 供网页端 /audio/*.wav 路由在未放置自定义真人录音时兜底返回，彻底消除 404 失声问题。
 */

'use strict';

const SAMPLE_RATE = 22050;
const GAP_MS = 40;
const AMPLITUDE = 0.40;

/**
 * 合成多音节提示音 WAV Buffer（首尾 10ms 线性淡入淡出防爆音）
 * @param {number[]} freqs 频率序列（Hz）
 * @param {number} toneMs 每个音节时长（毫秒）
 * @param {number} [gapMs] 音节间隔时长（毫秒）
 * @returns {Buffer}
 */
function synthesizeToneWav(freqs, toneMs, gapMs) {
  const list = Array.isArray(freqs) && freqs.length > 0 ? freqs : [880];
  const durMs = Math.max(20, Number(toneMs) || 150);
  const pauseMs = Math.max(0, gapMs !== undefined ? Number(gapMs) : GAP_MS);
  const toneSamples = Math.floor((SAMPLE_RATE * durMs) / 1000);
  const gapSamples = Math.floor((SAMPLE_RATE * pauseMs) / 1000);
  const totalSamples = list.length * toneSamples + Math.max(0, list.length - 1) * gapSamples;
  const dataBytes = totalSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);

  // RIFF 头
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');

  // fmt 子块（PCM / 单声道 / 16-bit）
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);

  // data 子块
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  const fadeSamples = Math.max(1, Math.floor(SAMPLE_RATE / 100)); // 约 10ms
  let offset = 44;

  for (let t = 0; t < list.length; t++) {
    const freq = Number(list[t]) || 880;
    for (let i = 0; i < toneSamples; i++) {
      let env = 1.0;
      if (i < fadeSamples) {
        env = i / fadeSamples;
      } else if (i > toneSamples - fadeSamples) {
        env = (toneSamples - i) / fadeSamples;
      }
      const sample = Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE) * AMPLITUDE * env;
      const pcm = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
      buf.writeInt16LE(pcm, offset);
      offset += 2;
    }
    if (t < list.length - 1 && gapSamples > 0) {
      // Buffer.alloc 已清零，只需推进偏移
      offset += gapSamples * 2;
    }
  }

  return buf;
}

/** 启动时预合成并缓存 7 个标准提示音 */
const BUILTIN_WAVS = {
  'new_order.wav': synthesizeToneWav([660, 880, 1100, 880, 1100], 160),
  'merchant_accepted.wav': synthesizeToneWav([587, 784], 150),
  'merchant_rejected.wav': synthesizeToneWav([392, 294], 180),
  'order_cancelled.wav': synthesizeToneWav([880, 587, 392, 880, 587, 392], 150),
  'accepted.wav': synthesizeToneWav([523, 659, 784], 140),
  'rejected.wav': synthesizeToneWav([440, 311, 440], 200),
  'call_alert.wav': synthesizeToneWav([880, 660, 880], 180)
};

/**
 * 获取预合成提示音 Buffer；未知文件名返回 null
 * @param {string} fileName
 * @returns {Buffer|null}
 */
function getBuiltinWavBuffer(fileName) {
  const key = String(fileName || '').trim();
  if (!Object.prototype.hasOwnProperty.call(BUILTIN_WAVS, key)) {
    return null;
  }
  return BUILTIN_WAVS[key];
}

module.exports = {
  synthesizeToneWav,
  getBuiltinWavBuffer
};
