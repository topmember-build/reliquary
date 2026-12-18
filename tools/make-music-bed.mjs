// Original music bed for the Reliquary demo film.
// Everything is synthesized locally from sine waves, deterministic noise,
// envelopes, delays and a small Schroeder reverb. No samples, no third-party
// music and no license encumbrance. Deterministic: same output every run.
//
// Usage: node tools/make-music-bed.mjs [output.wav]
// Default output: media/tmp-demo/reliquary-music.wav (ignored by git)
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const SR = 48000;
const DURATION = 31.4;
const N = Math.round(SR * DURATION);
const BPM = 96;
const BEAT = 60 / BPM;
const BAR = BEAT * 4;
const EIGHTH = BEAT / 2;
const TAU = Math.PI * 2;

const midi = (m) => 440 * 2 ** ((m - 69) / 12);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const smooth = (x) => {
  const v = clamp(x, 0, 1);
  return v * v * (3 - 2 * v);
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const noise = mulberry32(0x5c1d3a);
const pan = (p) => {
  const a = ((clamp(p, -1, 1) + 1) * Math.PI) / 4;
  return [Math.cos(a), Math.sin(a)];
};

const mixL = new Float32Array(N);
const mixR = new Float32Array(N);
const sendL = new Float32Array(N);
const sendR = new Float32Array(N);
const arpL = new Float32Array(N);
const arpR = new Float32Array(N);

// 96 BPM, four-beat bars of 2.5 s. Pad chords overlap by roughly one second.
const CHORDS = [
  { start: 0, end: 6.0, pad: [45, 52, 55, 59, 60, 64], bass: 45, arp: [69, 72, 76, 79, 83, 84] },
  { start: 5, end: 11.0, pad: [41, 48, 53, 57, 60, 64], bass: 41, arp: [65, 69, 72, 76, 79, 84] },
  { start: 10, end: 16.0, pad: [48, 55, 59, 64, 67], bass: 36, arp: [72, 76, 79, 83, 84, 88] },
  { start: 15, end: 21.0, pad: [43, 50, 55, 59, 62, 64], bass: 43, arp: [67, 71, 74, 76, 79, 83] },
  { start: 20, end: 26.0, pad: [45, 52, 55, 59, 60, 64], bass: 45, arp: [69, 72, 76, 79, 83, 84] },
  { start: 25, end: DURATION, pad: [48, 55, 59, 62, 64, 67], bass: 36, arp: [72, 76, 79, 83, 86, 88] }
];
const chordAt = (t) => {
  let found = CHORDS[0];
  for (const c of CHORDS) if (t >= c.start) found = c;
  return found;
};

// Warm detuned pad: two slightly detuned voices per note, four partials,
// slow independent amplitude drift, constant-power panning.
for (let ci = 0; ci < CHORDS.length; ci++) {
  const chord = CHORDS[ci];
  const t0 = chord.start;
  const t1 = chord.end;
  const i0 = Math.max(0, Math.floor(t0 * SR));
  const i1 = Math.min(N, Math.ceil(t1 * SR));
  const attack = ci === 0 ? 1.4 : 1.0;
  const release = ci === CHORDS.length - 1 ? 2.8 : 1.8;
  const noteGain = 0.048 / Math.sqrt(chord.pad.length / 5);
  for (let ni = 0; ni < chord.pad.length; ni++) {
    const base = midi(chord.pad[ni]);
    for (let v = 0; v < 2; v++) {
      const f = base * 2 ** ((v === 0 ? -5.5 : 5.5) / 1200);
      const [gl, gr] = pan(v === 0 ? -0.52 : 0.52);
      const lfoRate = 0.09 + 0.023 * ni + 0.017 * v;
      const lfoPhase = 1.7 * ni + 0.9 * v + 0.4 * ci;
      const lfoDepth = 0.14;
      const w = (TAU * f) / SR;
      let ph = 0.3 * ni + 1.1 * v;
      for (let i = i0; i < i1; i++) {
        const t = i / SR;
        const env = smooth((t - t0) / attack) * (1 - smooth((t - (t1 - release)) / release));
        const amp = env * noteGain * (1 - lfoDepth + lfoDepth * Math.sin(TAU * lfoRate * (t - t0) + lfoPhase));
        const x =
          Math.sin(ph) +
          0.3 * Math.sin(2 * ph + 0.5) +
          0.11 * Math.sin(3 * ph + 1.2) +
          0.045 * Math.sin(4 * ph + 2.0);
        const s = x * amp;
        mixL[i] += s * gl;
        mixR[i] += s * gr;
        sendL[i] += s * gl * 0.45;
        sendR[i] += s * gr * 0.45;
        ph += w;
      }
    }
  }
}

// Soft sub bass following each chord root.
for (let ci = 0; ci < CHORDS.length; ci++) {
  const chord = CHORDS[ci];
  const last = ci === CHORDS.length - 1;
  const t0 = chord.start;
  const tEnd = last ? DURATION : chord.end + 0.2;
  const i0 = Math.max(0, Math.floor(t0 * SR));
  const i1 = Math.min(N, Math.ceil(tEnd * SR));
  const f = midi(chord.bass);
  const w = (TAU * f) / SR;
  const decayEnd = last ? 1.6 : 0.7;
  let ph = 0;
  for (let i = i0; i < i1; i++) {
    const t = i / SR;
    const env =
      smooth((t - t0) / (last ? 0.4 : 0.25)) *
      (1 - smooth((t - (tEnd - decayEnd)) / decayEnd));
    const x = Math.sin(ph) + 0.16 * Math.sin(2 * ph + 0.3) + 0.05 * Math.sin(3 * ph + 0.8);
    const s = x * env * 0.105;
    mixL[i] += s * 0.7071;
    mixR[i] += s * 0.7071;
    ph += w;
  }
}

// Plucked eighth-note arpeggio on chord tones, with a dotted-eighth ping-pong delay.
function addPluck(t0, m, gain, panPos, decay = 0.27, dur = 1.25) {
  const f = midi(m);
  const i0 = Math.max(0, Math.floor(t0 * SR));
  const i1 = Math.min(N, Math.floor((t0 + dur) * SR));
  const [gl, gr] = pan(panPos);
  for (let i = i0; i < i1; i++) {
    const t = i / SR - t0;
    const env =
      Math.min(1, t / 0.004) *
      Math.exp(-t / decay) *
      (1 - smooth((t - (dur - 0.25)) / 0.25));
    const x =
      Math.sin(TAU * f * t) +
      0.34 * Math.exp(-t / (decay * 0.55)) * Math.sin(TAU * 2 * f * t + 0.3) +
      0.13 * Math.exp(-t / (decay * 0.4)) * Math.sin(TAU * 3 * f * t + 0.9);
    const s = x * env * gain;
    arpL[i] += s * gl;
    arpR[i] += s * gr;
  }
}
const PATTERNS = [
  [0, 2, 4, 2, 1, 3, 5, 3],
  [0, 3, 2, 4, 1, 5, 3, 2]
];
const ACCENTS = [1.0, 0.62, 0.78, 0.55, 0.88, 0.6, 0.74, 0.54];
const PANS = [-0.28, 0.22, -0.1, 0.3, -0.24, 0.14, -0.04, 0.26];
for (let k = 12; k * EIGHTH < 28.9; k++) {
  const t = k * EIGHTH;
  const chord = chordAt(t);
  const idx = k - 12;
  const pool = chord.arp;
  const note = pool[PATTERNS[Math.floor(idx / 8) % 2][idx % 8]];
  const gain =
    0.072 *
    ACCENTS[idx % 8] *
    smooth((t - 3.6) / 1.2) *
    (1 - smooth((t - 26.5) / 2.0));
  if (gain > 0.0008) addPluck(t, note, gain, PANS[idx % 8]);
}

// Dotted-eighth feedback delay for width and movement.
{
  const D = Math.round(SR * BEAT * 0.75);
  const fb = 0.36;
  const wetL = new Float32Array(N);
  const wetR = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const fromR = i >= D ? wetL[i - D] : 0;
    const fromL = i >= D ? wetR[i - D] : 0;
    wetL[i] = arpL[i] + fb * fromL;
    wetR[i] = arpR[i] + fb * fromR;
  }
  let lpL = 0;
  let lpR = 0;
  for (let i = 0; i < N; i++) {
    lpL += 0.42 * (wetL[i] - arpL[i] - lpL);
    lpR += 0.42 * (wetR[i] - arpR[i] - lpR);
    mixL[i] += arpL[i] + 0.3 * lpL;
    mixR[i] += arpR[i] + 0.3 * lpR;
    sendL[i] += lpL * 0.16;
    sendR[i] += lpR * 0.16;
  }
}

// Soft low pulse on beats 1 and 3, entering at the first chord change.
function addKick(t0, gain) {
  const dur = 0.45;
  const i0 = Math.max(0, Math.floor(t0 * SR));
  const i1 = Math.min(N, Math.floor((t0 + dur) * SR));
  let ph = 0;
  for (let i = i0; i < i1; i++) {
    const t = i / SR - t0;
    const f = 46 + 95 * Math.exp(-t / 0.032);
    ph += (TAU * f) / SR;
    const env = Math.min(1, t / 0.003) * Math.exp(-t / 0.13);
    const s = Math.sin(ph) * env * gain;
    mixL[i] += s * 0.7071;
    mixR[i] += s * 0.7071;
  }
}
for (let b = 2; b <= 9; b++) {
  const gain = 0.105 * (b === 2 ? 0.85 : 1);
  addKick(b * BAR, gain);
  addKick(b * BAR + BEAT * 2, gain * 0.92);
}

// Quiet off-beat high-passed noise ticks from the end of bar 1.
function addHat(t0, gain, panPos) {
  const dur = 0.09;
  const i0 = Math.max(0, Math.floor(t0 * SR));
  const i1 = Math.min(N, Math.floor((t0 + dur) * SR));
  const [gl, gr] = pan(panPos);
  const rc = 1 / (TAU * 6500);
  const a = rc / (rc + 1 / SR);
  let hp = 0;
  let prev = 0;
  for (let i = i0; i < i1; i++) {
    const t = i / SR - t0;
    const x = noise() * 2 - 1;
    hp = a * (hp + x - prev);
    prev = x;
    const env = Math.min(1, t / 0.002) * Math.exp(-t / 0.022);
    const s = hp * env * gain;
    mixL[i] += s * gl;
    mixR[i] += s * gr;
    sendL[i] += s * gl * 0.3;
    sendR[i] += s * gr * 0.3;
  }
}
for (let b = 1; b <= 9; b++) {
  const ramp = b < 3 ? 0.6 : 1;
  for (let j = 0; j < 4; j++) {
    const t = b * BAR + j * BEAT + BEAT / 2;
    addHat(t, 0.016 * ramp * (j % 2 === 0 ? 1 : 0.8), j % 2 === 0 ? -0.3 : 0.3);
  }
}

// Bell tones: opening motif, acceptance chime at 19.7 s and end-card chord at 25.4 s.
function addBell(t0, m, gain, panPos, decay = 0.8) {
  const f = midi(m);
  const dur = 2.4;
  const i0 = Math.max(0, Math.floor(t0 * SR));
  const i1 = Math.min(N, Math.floor((t0 + dur) * SR));
  const [gl, gr] = pan(panPos);
  const partials = [
    [1, 1, 1],
    [2.005, 0.32, 0.6],
    [3.01, 0.14, 0.42],
    [4.12, 0.05, 0.3]
  ];
  for (let i = i0; i < i1; i++) {
    const t = i / SR - t0;
    const env = Math.min(1, t / 0.004) * (1 - smooth((t - (dur - 0.4)) / 0.4));
    let x = 0;
    for (const [ratio, amp, dec] of partials) {
      x += amp * Math.exp(-t / (decay * dec)) * Math.sin(TAU * f * ratio * t + ratio);
    }
    const s = x * env * gain;
    mixL[i] += s * gl;
    mixR[i] += s * gr;
    sendL[i] += s * gl * 0.7;
    sendR[i] += s * gr * 0.7;
  }
}
addBell(0.35, 76, 0.033, -0.15, 0.9);
addBell(0.62, 81, 0.026, 0.2, 0.8);
addBell(19.7, 76, 0.042, -0.22, 0.75);
addBell(19.84, 79, 0.038, 0.16, 0.75);
addBell(19.98, 83, 0.034, -0.08, 0.8);
addBell(20.12, 86, 0.03, 0.24, 0.85);
addBell(25.42, 72, 0.04, -0.2, 0.9);
addBell(25.56, 79, 0.036, 0.18, 0.9);
addBell(25.7, 83, 0.032, -0.06, 0.95);
addBell(25.84, 88, 0.028, 0.22, 1.0);

// Airy riser into the end card (23.7 to 25.48 s).
{
  const t0 = 23.7;
  const t1 = 25.48;
  const dur = t1 - t0;
  const i0 = Math.floor(t0 * SR);
  const i1 = Math.min(N, Math.floor(t1 * SR));
  const r1 = mulberry32(0x1234);
  const r2 = mulberry32(0x5678);
  let lpL = 0;
  let lpR = 0;
  for (let i = i0; i < i1; i++) {
    const now = i / SR;
    const u = (now - t0) / dur;
    const cutoff = 350 + 5200 * u * u;
    const a = 1 - Math.exp((-TAU * cutoff) / SR);
    lpL += a * (r1() * 2 - 1 - lpL);
    lpR += a * (r2() * 2 - 1 - lpR);
    const env = smooth(u) ** 2 * (1 - smooth((now - 25.34) / 0.14));
    const g = 0.028 * env;
    mixL[i] += lpL * g;
    mixR[i] += lpR * g;
    sendL[i] += lpL * g * 0.7;
    sendR[i] += lpR * g * 0.7;
  }
}

// Small Schroeder reverb on the send bus: six damped combs then three allpasses.
function reverbChannel(input, spread) {
  const combs = [1214, 1292, 1389, 1475, 1547, 1622].map((d) => d + spread);
  const allpasses = [605, 480, 371].map((d) => d + Math.floor(spread / 2));
  const sum = new Float32Array(N);
  for (const d of combs) {
    const buf = new Float32Array(d);
    let idx = 0;
    let store = 0;
    for (let i = 0; i < N; i++) {
      const out = buf[idx];
      store = out * 0.72 + store * 0.28;
      buf[idx] = input[i] + store * 0.8;
      idx++;
      if (idx === d) idx = 0;
      sum[i] += out;
    }
  }
  let sig = sum;
  for (const d of allpasses) {
    const buf = new Float32Array(d);
    let idx = 0;
    const next = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const buffered = buf[idx];
      const out = buffered - sig[i];
      buf[idx] = sig[i] + buffered * 0.5;
      idx++;
      if (idx === d) idx = 0;
      next[i] = out;
    }
    sig = next;
  }
  return sig;
}
{
  const wetL = reverbChannel(sendL, 0);
  const wetR = reverbChannel(sendR, 31);
  const wetGain = 0.17;
  for (let i = 0; i < N; i++) {
    mixL[i] += wetL[i] * wetGain;
    mixR[i] += wetR[i] * wetGain;
  }
}

// Master: normalize RMS, protect peaks, dither to 16-bit PCM.
let peak = 0;
let sumSq = 0;
for (let i = 0; i < N; i++) {
  const l = mixL[i];
  const r = mixR[i];
  const al = Math.abs(l);
  const ar = Math.abs(r);
  if (al > peak) peak = al;
  if (ar > peak) peak = ar;
  sumSq += l * l + r * r;
}
const rms = Math.sqrt(sumSq / (2 * N));
const targetRms = 10 ** (-18.8 / 20);
let gain = targetRms / rms;
const ceiling = 10 ** (-1.2 / 20);
if (peak * gain > ceiling) gain = ceiling / peak;

const outPath = resolve(process.argv[2] || 'media/tmp-demo/reliquary-music.wav');
mkdirSync(dirname(outPath), { recursive: true });
const pcm = Buffer.alloc(44 + N * 4);
pcm.write('RIFF', 0);
pcm.writeUInt32LE(36 + N * 4, 4);
pcm.write('WAVE', 8);
pcm.write('fmt ', 12);
pcm.writeUInt32LE(16, 16);
pcm.writeUInt16LE(1, 20);
pcm.writeUInt16LE(2, 22);
pcm.writeUInt32LE(SR, 24);
pcm.writeUInt32LE(SR * 4, 28);
pcm.writeUInt16LE(4, 32);
pcm.writeUInt16LE(16, 34);
pcm.write('data', 36);
pcm.writeUInt32LE(N * 4, 40);
const dither = mulberry32(0xc0ffee);
let outPeak = 0;
for (let i = 0; i < N; i++) {
  for (const [ch, buf] of [
    [0, mixL],
    [1, mixR]
  ]) {
    const d = (dither() + dither() - 1) * 0.5;
    const v = clamp(buf[i] * gain * 32767 + d, -32768, 32767);
    const rounded = Math.round(v);
    const abs = Math.abs(rounded);
    if (abs > outPeak) outPeak = abs;
    pcm.writeInt16LE(rounded, 44 + i * 4 + ch * 2);
  }
}
writeFileSync(outPath, pcm);
console.error(
  `music bed: ${outPath} | ${DURATION}s ${SR}Hz stereo 16-bit | ` +
    `mix peak ${(20 * Math.log10(peak || 1)).toFixed(2)} dBFS, rms ${(20 * Math.log10(rms || 1)).toFixed(2)} dBFS, ` +
    `gain ${(20 * Math.log10(gain)).toFixed(2)} dB, out peak ${(20 * Math.log10(outPeak / 32767)).toFixed(2)} dBFS`
);
