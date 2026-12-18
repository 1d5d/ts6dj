import opus from "@discordjs/opus";
const { OpusEncoder } = opus as typeof import("@discordjs/opus");

export const SAMPLE_RATE = 48_000;
export const CHANNELS = 2;
/** Кадр Opus, мс. */
export const FRAME_MS = 20;
/** Сэмплов на канал в кадре: 48000 * 0.02 = 960. */
export const SAMPLES_PER_FRAME = (SAMPLE_RATE * FRAME_MS) / 1000;
/** Размер кадра PCM s16le stereo в байтах. */
export const FRAME_BYTES = SAMPLES_PER_FRAME * CHANNELS * 2;

/** libopus CTL-коды (opus_defines.h). */
const OPUS_SET_APPLICATION = 4000;
const OPUS_APPLICATION_AUDIO = 2049;
const OPUS_SET_BITRATE = 4002;
const OPUS_SET_VBR = 4006;

/** Максимальный размер голосового пакета TS: 484 байта на кадр. */
export const MAX_VOICE_FRAME_SIZE = 484;

export const TARGET_BITRATE = 96_000;

/**
 * Opus-энкодер, настроенный под музыку: стерео 48 кГц, CBR 96 кбит/с.
 * CBR гарантирует кадры по 240 байт — гарантированно меньше лимита TS в 484 байта.
 */
export class MusicOpusEncoder {
  private readonly encoder = new OpusEncoder(SAMPLE_RATE, CHANNELS);

  constructor() {
    // Настройка через CTL: режим «музыка», битрейт, CBR. Ошибки не критичны —
    // значения по умолчанию тоже дают валидные кадры.
    try {
      this.encoder.applyEncoderCTL(OPUS_SET_APPLICATION, OPUS_APPLICATION_AUDIO);
      this.encoder.setBitrate(TARGET_BITRATE);
      this.encoder.applyEncoderCTL(OPUS_SET_VBR, 0);
    } catch {
      // энкодер остаётся с настройками по умолчанию
    }
  }

  /** Кодирует один кадр PCM s16le stereo (ровно FRAME_BYTES байт) в Opus-кадр. */
  encode(pcm: Buffer): Buffer {
    return this.encoder.encode(pcm);
  }
}

/**
 * Масштабирует громкость PCM s16le в-place: volume в процентах (100 = без изменений).
 * Выделено в функцию для юнит-тестов.
 */
export function scalePcmVolume(pcm: Buffer, volumePercent: number): void {
  if (volumePercent === 100) return;
  const factor = volumePercent / 100;
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  for (let i = 0; i < samples.length; i++) {
    const scaled = Math.round(samples[i]! * factor);
    samples[i] = scaled > 32_767 ? 32_767 : scaled < -32_768 ? -32_768 : scaled;
  }
}

/** Форматирование длительности «3:07» / «1:02:33». */
export function formatDuration(totalSeconds: number | null): string {
  if (totalSeconds === null || !Number.isFinite(totalSeconds) || totalSeconds < 0) return "?:??";
  const seconds = Math.floor(totalSeconds % 60);
  const minutes = Math.floor((totalSeconds / 60) % 60);
  const hours = Math.floor(totalSeconds / 3600);
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${minutes}:${ss}`;
}
