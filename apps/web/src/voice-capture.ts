const RATE = 16_000;
const SECONDS = 90;
const PHASES = 128;

interface VoiceHandlers {
  onLevel(seconds: number, level: number): void;
  onLimit(): void;
  onError(message: string): void;
}

function contextClass(): typeof AudioContext | undefined {
  return window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

/** Probe the actual capture path without opening a device or requesting permission. */
export function canCaptureVoice(): boolean {
  if (typeof window === 'undefined' || !window.isSecureContext ||
      typeof window.navigator?.mediaDevices?.getUserMedia !== 'function') return false;
  const Context = contextClass();
  return typeof Context === 'function' && typeof Context.prototype?.createMediaStreamSource === 'function' &&
    typeof Context.prototype.createScriptProcessor === 'function' && typeof Context.prototype.resume === 'function' &&
    typeof Context.prototype.close === 'function';
}

/** Windowed sinc, normalized for unity gain at each fractional sample
 * position. Leave a transition band below 8 kHz before decimating. */
function lowPass(rate: number, half: number): Float32Array[] {
  const cutoff = 0.44 * Math.min(1, RATE / rate);
  return Array.from({ length: PHASES + 1 }, (_, phase) => {
    const weights = new Float32Array(half * 2);
    let sum = 0;
    for (let i = 0; i < weights.length; i++) {
      const x = i - half + 1 - phase / PHASES;
      const sinc = x ? Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x) : 2 * cutoff;
      const weight = sinc * (0.5 + 0.5 * Math.cos(Math.PI * x / half));
      weights[i] = weight;
      sum += weight;
    }
    return weights.map(value => value / sum);
  });
}

/** Resample incrementally. Keep one filter window between callbacks, not
 * 90 seconds of device-rate floats. The output fits in 2.88 MB. */
class VoicePcm {
  private readonly data = new DataView(new ArrayBuffer(RATE * SECONDS * 2));
  private readonly half: number;
  private readonly history: Float32Array;
  private readonly filter: Float32Array[];
  private frames = 0;
  private written = 0;
  private loudest = 0;

  constructor(private readonly rate: number) {
    this.half = rate === RATE ? 0 : Math.ceil(12 * Math.max(1, rate / RATE));
    this.history = new Float32Array(this.half * 2);
    this.filter = this.half ? lowPass(rate, this.half) : [];
  }

  get seconds(): number { return this.frames / this.rate; }

  push(input: AudioBuffer): number {
    const count = Math.min(input.length, SECONDS * this.rate - this.frames);
    const block = new Float32Array(this.history.length + count);
    block.set(this.history);
    const mono = block.subarray(this.history.length);
    for (let c = 0; c < input.numberOfChannels; c++) {
      const channel = input.getChannelData(c);
      for (let i = 0; i < count; i++) mono[i] = mono[i]! + channel[i]! / input.numberOfChannels;
    }
    let energy = 0;
    for (const sample of mono) energy += sample * sample;
    const rms = Math.sqrt(energy / count);
    this.loudest = Math.max(this.loudest, rms);
    this.convert(block);
    this.history.set(block.subarray(count));
    this.frames += count;
    return Math.min(1, rms * 8);
  }

  private convert(block: Float32Array, final = false): void {
    const origin = this.frames - this.history.length;
    // Use absolute indices so 44.1 kHz input never drifts across block boundaries.
    const boundary = (origin + block.length - this.half) * RATE / this.rate;
    const end = final ? Math.round(boundary) : Math.ceil(boundary);
    for (; this.written < end; this.written++) {
      const position = (this.written * this.rate - origin * RATE) / RATE;
      const base = Math.floor(position);
      let value = 0;
      if (this.half) {
        const weights = this.filter[Math.round((position - base) * PHASES)]!;
        const offset = base - this.half + 1;
        for (let j = 0; j < weights.length; j++) value += block[offset + j]! * weights[j]!;
      } else value = block[base]!;
      const sample = Math.max(-1, Math.min(1, value));
      this.data.setInt16(this.written * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
    }
  }

  finish(): string {
    if (this.seconds < 0.25) throw new Error('录音太短，请说完一句话再点完成。');
    if (!(this.loudest > 0.001)) throw new Error('没有听到声音，请检查麦克风或靠近一点再试。');
    // Flush the final half window with silence.
    const tail = new Float32Array(this.history.length + this.half);
    tail.set(this.history);
    this.convert(tail, true);
    const bytes = new Uint8Array(this.data.buffer, 0, this.written * 2);
    // Small multiples of three avoid both Safari's argument limit and interior padding.
    let encoded = '';
    for (let i = 0; i < bytes.length; i += 12_288) {
      encoded += btoa(String.fromCharCode(...bytes.subarray(i, i + 12_288)));
    }
    return encoded;
  }
}

function microphoneError(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return '请在网站和系统设置中允许浏览器访问麦克风。';
  if (name === 'NotFoundError' || name === 'NotReadableError') return '麦克风不可用，请检查设备是否连接或被占用。';
  return '无法启动麦克风，请关闭其他录音应用后重试。';
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    track.onended = null;
    track.stop();
  }
}

/** Call directly from the tap handler. WebKit needs the context started
 * before the permission dialog consumes the user's activation. */
export function startVoiceCapture(handlers: VoiceHandlers): { stop(): string; cancel(): void } {
  let context: AudioContext | undefined;
  let unlock: AudioBufferSourceNode | undefined;
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let processor: ScriptProcessorNode | undefined;
  let pcm: VoicePcm | undefined;
  let timeout: number | undefined;
  let deadline: number | undefined;
  let active = true;
  const release = () => {
    if (!active) return;
    active = false;
    window.clearTimeout(timeout);
    window.clearTimeout(deadline);
    if (processor) processor.onaudioprocess = null;
    if (stream) stopTracks(stream);
    for (const node of [unlock, source, processor]) {
      try { node?.disconnect(); } catch { /* WebKit may already have detached the graph. */ }
    }
    if (context) {
      context.onstatechange = null;
      if (context.state !== 'closed') void context.close().catch(() => {});
    }
    stream = source = processor = unlock = context = undefined;
  };
  const cancel = () => { release(); pcm = undefined; };
  const stop = () => {
    const audio = pcm;
    cancel();
    if (!audio) throw new Error('尚未录到声音，请等麦克风启动后再说话。');
    return audio.finish();
  };
  const fail = (message: string) => {
    if (!active) return;
    cancel();
    handlers.onError(message);
  };
  const limit = () => {
    if (!active) return;
    release();
    handlers.onLimit();
  };
  const watch = (delay: number, message: string) => {
    window.clearTimeout(timeout);
    timeout = window.setTimeout(() => fail(message), delay);
  };
  const interrupted = '麦克风录音中断，请检查设备后重试。';
  const connect = (media: MediaStream) => {
    if (!active || !context) return stopTracks(media);
    stream = media;
    const track = stream.getAudioTracks()[0];
    if (!track || track.readyState === 'ended') return fail(interrupted);
    track.onended = () => fail(interrupted);
    context.onstatechange = () => {
      if (context?.state === 'closed') fail(interrupted);
    };
    const rate = context.sampleRate;
    pcm = new VoicePcm(rate);
    source = context.createMediaStreamSource(stream);
    // ScriptProcessor keeps stop() synchronous on Safari and avoids loading
    // an additional worklet module. Never play the microphone back.
    processor = context.createScriptProcessor(rate < 24_000 ? 1024 : 2048, 2, 1);
    let nextLevel = 0;
    processor.onaudioprocess = event => {
      if (!active || !pcm) return;
      event.outputBuffer.getChannelData(0).fill(0);
      if (track.muted || context?.state !== 'running') return;
      const level = pcm.push(event.inputBuffer);
      if (pcm.seconds >= nextLevel) {
        nextLevel += 1 / 6;
        watch(4000, interrupted);
        handlers.onLevel(pcm.seconds, level);
      }
      if (pcm && pcm.seconds >= SECONDS) limit();
    };
    source.connect(processor);
    processor.connect(context.destination);
    if (context.state !== 'running') void context.resume().catch(() => fail(interrupted));
    watch(10_000, '麦克风没有返回录音，请检查权限和音频设备后重试。');
    deadline = window.setTimeout(limit, SECONDS * 1000);
  };

  try {
    const Context = contextClass();
    if (!window.isSecureContext) queueMicrotask(() => fail('请通过 HTTPS 打开页面后使用语音输入。'));
    else if (!Context || !canCaptureVoice()) queueMicrotask(() => fail('录音不可用，请直接输入文字。'));
    else {
      context = new Context();
      // Do not await resume(): some iPhones only resolve it after granting access.
      void context.resume().catch(() => {});
      if (context.state !== 'running') {
        // Older WebKit also requires a source started during the gesture.
        unlock = context.createBufferSource();
        unlock.buffer = context.createBuffer(1, 1, context.sampleRate);
        unlock.connect(context.destination);
        unlock.start(0);
      }
      watch(30_000, '麦克风授权超时，请允许访问后重试。');
      void window.navigator.mediaDevices.getUserMedia({ audio: true }).then(connect).catch(error => fail(microphoneError(error)));
    }
  } catch (error) {
    queueMicrotask(() => fail(microphoneError(error)));
  }
  return { stop, cancel };
}
