/** Roda na linha de som do navegador: recebe os blocos capturados e os entrega no ritmo da transmissão. */

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

const CHANNELS = 2;
/** 30 ms de folga; acima de 200 ms, o som estaria ficando para trás da imagem. */
const PREBUFFER = 1_440 * CHANNELS;
const LIMIT = 9_600 * CHANNELS;

class Feed extends AudioWorkletProcessor {
  private readonly ring = new Float32Array(48_000 * CHANNELS);
  private start = 0;
  private count = 0;
  private flowing = false;

  constructor() {
    super();
    this.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      for (let i = 0; i < data.length; i++) this.ring[(this.start + this.count + i) % this.ring.length] = data[i]!;
      this.count += data.length;
      if (this.count > LIMIT) {
        this.start = (this.start + this.count - PREBUFFER) % this.ring.length;
        this.count = PREBUFFER;
      }
    };
  }

  process(_inputs: Float32Array[][], [output]: Float32Array[][]): boolean {
    const [left, right] = output!;
    if (!left || !right) return true;
    if (!this.flowing && this.count < PREBUFFER) return true;
    this.flowing = this.count >= left.length * CHANNELS;
    for (let i = 0; i < left.length && this.count > 0; i++) {
      left[i] = this.ring[this.start]!;
      right[i] = this.ring[(this.start + 1) % this.ring.length]!;
      this.start = (this.start + CHANNELS) % this.ring.length;
      this.count -= CHANNELS;
    }
    return true;
  }
}

registerProcessor('kino-feed', Feed);
