import WebSocket from "ws";
import { createHmac, randomUUID } from "node:crypto";
import { BaseRealtimeTTSClient } from "../realtime-tts-client.js";
import { TTSAuthError, TTSError, TTSProtocolError } from "../../core/errors.js";
import type { TencentTTSConfig, TTSAudioFormat, TTSCapabilities, TTSWord } from "../types.js";

const DEFAULT_URL = "wss://tts.cloud.tencent.com/stream_wsv2";
const DEFAULT_SAMPLE_RATE = 16000;
/** 签名有效期（秒）：文档要求小于 90 天，1 小时足够握手。 */
const SIGN_TTL_SECONDS = 3600;
const CLOSE_DRAIN_MS = 3000;

/**
 * 腾讯云流式文本语音合成（`stream_wsv2`）适配器。
 *
 * 参考文档：https://cloud.tencent.com/document/product/1073/108595
 *
 * 协议要点（均为实测确认）：
 * - 端点 `wss://tts.cloud.tencent.com/stream_wsv2?...&Signature=...`，
 *   签名原文 = `GET` + `host/path` + `?<除 Signature 外全部参数按 key 升序的原始 k=v 串>`，
 *   HMAC-SHA1(SecretKey) 后 base64 再 URL-encode（**与 ASR 的签名前缀不同**）。
 * - 握手成功后服务端先回 `code=0`，再回 `ready=1`；此时才能发文本。
 * - 上行是 JSON 指令：`ACTION_SYNTHESIS`（data=文本，可逐字/逐句增量发送）、
 *   `ACTION_COMPLETE`（data=""）表示本轮文本结束。
 * - 下行二进制帧是音频；文本帧带 `final` / `ready` / `heartbeat`，以及
 *   `result.subtitles`（某一句的全部字符 + 逐字 BeginTime / EndTime / BeginIndex /
 *   EndIndex，毫秒）。**每收齐一句音频，服务端才下发该句的 subtitles**，所以它是天然的
 *   句边界：适配器压住最后一帧音频，等 subtitles 到达时标 `isFinal: true` 并带上句文本/时间戳。
 * - 收到 `ACTION_COMPLETE` 后服务端合成完残留文本并回 `final=1`，本轮连接即结束
 *   （文档要求客户端主动关闭），因此 `sessionReuse=false`，下一轮由适配器自动重连。
 */
export class TencentTTSClient extends BaseRealtimeTTSClient {
  private ws?: WebSocket;
  /** 收到 ready=1，可以发文本指令。 */
  private ready = false;
  /** 本轮已收尾（final=1），下一轮需要重连。 */
  private spent = false;
  /** 本轮已发过文本（决定 flush 时是否需要发 ACTION_COMPLETE）。 */
  private roundOpen = false;
  /** 已发 ACTION_COMPLETE，正在等 final=1。 */
  private terminating = false;
  private flushRequested = false;
  private finishPromise?: Promise<void>;
  private finishResolve?: () => void;
  private pendingText: string[] = [];
  private sessionId = "";
  /** 句序号跨轮次递增，id/index 全局唯一。 */
  private sentenceSeq = 0;
  /** 正在接收音频的句子（字幕要等该句音频收完才到，所以先占位 id/index）。 */
  private activeSentence: Sentence | null = null;
  private heldChunk: HeldChunk | null = null;
  /** 内部主动收掉的 socket（本轮结束/轮间重连），不要把它的 close 上报成异常断开。 */
  private readonly quietCloses = new WeakSet<WebSocket>();

  private readonly appId: string;
  private readonly secretId: string;
  private readonly secretKey: string;
  private readonly url: string;
  private readonly voice: string;
  private readonly outputFormat: TTSAudioFormat;
  private readonly outputSampleRate: number;

  constructor(config: TencentTTSConfig) {
    super(config.options);
    this.appId = config.appId;
    this.secretId = config.apiKey;
    this.secretKey = config.apiSecret;
    this.url = config.url ?? DEFAULT_URL;
    this.voice = config.options?.voice?.trim() ?? "";
    this.outputFormat = config.options?.format ?? "pcm";
    this.outputSampleRate = config.options?.sampleRate ?? DEFAULT_SAMPLE_RATE;
  }

  get provider(): string {
    return "tencent";
  }

  get capabilities(): TTSCapabilities {
    return {
      transport: "websocket",
      incrementalText: true,
      // ACTION_COMPLETE 之后服务端回 final=1 并结束本轮，连接不能承载第二轮；
      // 适配器内部自动重连来兜，这里如实上报 false。
      sessionReuse: false,
      formats: ["pcm", "mp3"],
      sampleRates: [8000, 16000, 24000],
      instructions: false, // 无自然语言指令；情感等私有参数走 extra（EmotionCategory / EmotionIntensity）
      voiceCloning: false,
      wordTimestamps: true, // EnableSubtitle 的字幕带逐字起止时间（超自然音色暂不支持）
    };
  }

  protected async connectImpl(): Promise<void> {
    if (!this.voice) {
      throw new TTSError(
        "腾讯云 TTS 需要 options.voice（数字音色 ID，如 '101001'）；各家音色 ID 不通用，本库不猜默认值。",
        "missing-voice",
      );
    }
    if (!/^\d+$/.test(this.voice)) {
      throw new TTSError(
        `腾讯云 TTS 的 options.voice 需为数字音色 ID（VoiceType），收到: ${this.voice}`,
        "invalid-voice",
      );
    }
    if (this.outputFormat !== "pcm" && this.outputFormat !== "mp3") {
      throw new TTSError(
        `腾讯云 TTS 仅支持 pcm / mp3 输出，收到: ${this.outputFormat}`,
        "unsupported-format",
      );
    }
    this.resetRoundState();
    this.spent = false;
    await this.openSocket();
  }

  /** 建连（含签名）；同时用于首次连接与轮次之间的自动重连。 */
  private async openSocket(): Promise<void> {
    this.sessionId = randomUUID();
    const codec: "pcm" | "mp3" = this.outputFormat === "mp3" ? "mp3" : "pcm";
    const url = buildTencentTTSAuthUrl(this.url, {
      appId: this.appId,
      secretId: this.secretId,
      secretKey: this.secretKey,
      sessionId: this.sessionId,
      voiceType: Number(this.voice),
      codec,
      sampleRate: this.outputSampleRate,
      enableSubtitle: true,
      extra: this.extraParams(),
    });
    this.ws = new WebSocket(url);
    this.ready = false;

    await new Promise<void>((resolve, reject) => {
      const ws = this.ws;
      if (!ws) return reject(new TTSError("WebSocket 未初始化", "ws"));

      ws.on("open", () => {
        this.emitOpen();
        resolve();
      });
      ws.on("message", (data, isBinary) => this.onMessage(data, isBinary));
      ws.on("error", (err) => this.emitError(new TTSError("WebSocket 错误", "ws", err)));
      ws.on("close", (code, reason) => {
        if (this.quietCloses.has(ws)) {
          this.quietCloses.delete(ws);
          return; // 内部轮间收尾：不算异常断开
        }
        this.ready = false;
        this.releaseFinish();
        this.heldChunk = null;
        this.activeSentence = null;
        if (ws === this.ws) this.handleDisconnect(code, reason?.toString());
      });
      ws.on("unexpected-response", (_req, res) => {
        const status = res.statusCode ?? 0;
        const message = `握手失败：HTTP ${status}`;
        reject(
          status === 401 || status === 403
            ? new TTSAuthError(message, "handshake")
            : new TTSError(message, "handshake"),
        );
      });
    });
  }

  /* ------------------------------- 上行文本 ------------------------------- */

  protected sendTextImpl(text: string): void {
    if (!text) return;
    this.pendingText.push(text);
    this.pump();
  }

  protected flushImpl(): Promise<void> {
    // 本轮还没发过任何文本 → 无内容可合成。
    if (!this.roundOpen && this.pendingText.length === 0) return Promise.resolve();
    this.flushRequested = true;
    const pending = this.armFinish();
    if (this.ready) this.pump();
    else if (this.spent) void this.reconnectThenPump(); // 上一轮已收尾：换新连接再发
    return pending;
  }

  private pump(): void {
    if (!this.ready || this.terminating) return;
    while (this.pendingText.length > 0) {
      const text = this.pendingText.shift()!;
      this.roundOpen = true;
      this.sendCommand("ACTION_SYNTHESIS", text);
    }
    if (this.flushRequested && this.roundOpen) {
      this.sendCommand("ACTION_COMPLETE", "");
      this.terminating = true;
    }
  }

  private sendCommand(action: "ACTION_SYNTHESIS" | "ACTION_COMPLETE", data: string): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        session_id: this.sessionId,
        message_id: randomUUID(),
        action,
        data,
      }),
    );
  }

  /** 收尾后连接不可复用：换一条新连接继续服务后续文本。 */
  private async reconnectThenPump(): Promise<void> {
    if (!this.spent) return; // 正在连或已就绪，交给 pump
    try {
      this.spent = false;
      this.resetRoundState();
      await this.openSocket();
      this.pump();
    } catch (err) {
      this.emitError(new TTSError("重连失败", "reconnect", err));
      this.releaseFinish();
    }
  }

  /** 只清「轮内簿记」，不动 `flushRequested`（调用方的 flush 意图必须跨重连存活）。 */
  private resetRoundState(): void {
    this.roundOpen = false;
    this.terminating = false;
    this.activeSentence = null;
    this.heldChunk = null;
  }

  private armFinish(): Promise<void> {
    if (!this.finishPromise) {
      this.finishPromise = new Promise<void>((resolve) => {
        this.finishResolve = resolve;
      });
    }
    return this.finishPromise;
  }

  private releaseFinish(): void {
    const resolve = this.finishResolve;
    this.finishResolve = undefined;
    this.finishPromise = undefined;
    resolve?.();
  }

  /* ------------------------------- 下行事件 ------------------------------- */

  private onMessage(data: WebSocket.RawData, isBinary: boolean): void {
    if (isBinary) {
      this.onAudioFrame(new Uint8Array(Buffer.from(data as ArrayBuffer)));
      return;
    }

    let msg: any;
    try {
      msg = JSON.parse(data.toString());
    } catch (err) {
      this.emitError(new TTSProtocolError("无法解析腾讯云 TTS 文本帧", undefined, err));
      return;
    }

    const code = Number(msg?.code ?? 0);
    if (code !== 0) {
      this.onServerError(code, String(msg?.message ?? ""));
      return;
    }

    if (Number(msg?.ready) === 1) {
      this.ready = true;
      this.pump();
    }

    const subtitles = msg?.result?.subtitles;
    if (Array.isArray(subtitles) && subtitles.length > 0) this.onSentence(subtitles);

    if (Number(msg?.final) === 1) this.onFinal();
  }

  /** 一句的 subtitles 到达：该句音频已全部下发（最后一帧还压着），补上句文本/时间戳并标 isFinal。 */
  private onSentence(subtitles: any[]): void {
    // 没有在途音频（既没建句也没压帧）时字幕是异常/重复帧：忽略，避免凭空递增句序号。
    if (!this.activeSentence && !this.heldChunk) return;
    const sentence = this.activeSentence ?? this.beginSentence();
    const text = subtitles.map((s) => String(s?.Text ?? "")).join("");
    const words = toWords(subtitles);
    if (text) sentence.text = text;
    if (words) sentence.words = words;
    if (this.heldChunk) this.flushHeldChunk(this.heldChunk.sentence === sentence);
    this.activeSentence = null;
  }

  /**
   * 收到一帧音频：压住一帧再发，等 subtitles / 下一帧到达时才知道「上一帧是否本句最后一片」。
   * 与 DashScope 的做法一致：先按到达顺序懒建句，字幕到了再回填文本与时间戳。
   */
  private onAudioFrame(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    const sentence = this.activeSentence ?? this.beginSentence();
    if (this.heldChunk) this.flushHeldChunk(this.heldChunk.sentence !== sentence);
    this.heldChunk = { audio: bytes, sentence };
  }

  private beginSentence(): Sentence {
    const sentence: Sentence = { id: `s${++this.sentenceSeq}`, index: this.sentenceSeq };
    this.activeSentence = sentence;
    return sentence;
  }

  private flushHeldChunk(isFinal: boolean): void {
    const held = this.heldChunk;
    if (!held) return;
    this.heldChunk = null;
    const { sentence } = held;
    this.emitAudio({
      audio: held.audio,
      format: this.outputFormat,
      sampleRate: this.outputSampleRate,
      channels: 1,
      isFinal,
      id: sentence.id,
      index: sentence.index,
      ...(sentence.text ? { text: sentence.text } : {}),
      ...(sentence.words ? { words: sentence.words } : {}),
    });
  }

  private onFinal(): void {
    this.flushHeldChunk(true);
    this.activeSentence = null;
    this.roundOpen = false;
    this.terminating = false;
    this.flushRequested = false;
    this.ready = false;
    this.spent = true;
    this.releaseFinish();
    // 文档要求收到 final=1 后客户端主动关闭连接；这里静默关掉，逻辑会话仍可用（下一轮自动重连）。
    this.closeQuietly(this.ws);
    if (this.pendingText.length > 0) void this.reconnectThenPump();
  }

  private onServerError(code: number, message: string): void {
    const detail = `腾讯云 TTS 错误 ${code}${message ? `: ${message}` : ""}`;
    // 10003 鉴权失败；3022 = 服务未开通 / 资源包耗尽，同属授权配额类。
    const err = TTS_AUTH_CODES.has(code)
      ? new TTSAuthError(detail, String(code))
      : new TTSProtocolError(detail, String(code));
    this.emitError(err);
    this.flushHeldChunk(true);
    this.activeSentence = null;
    this.ready = false;
    this.spent = true;
    this.roundOpen = false;
    this.terminating = false;
    this.flushRequested = false;
    this.releaseFinish();
  }

  private closeQuietly(ws?: WebSocket): void {
    if (!ws) return;
    if (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) return;
    this.quietCloses.add(ws);
    try {
      ws.close(1000);
    } catch {
      this.quietCloses.delete(ws);
    }
  }

  /* -------------------------------- 关闭 --------------------------------- */

  protected async closeImpl(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    if (this.spent || ws.readyState === WebSocket.CLOSED) {
      // 本轮结束时连接已被内部静默收掉（或服务端已关闭）：补发一次主动关闭事件，
      // 避免 close 事件的语义随内部关闭时序变化。
      this.closeQuietly(ws);
      this.emitClose({ code: 1000 });
      return;
    }

    if (this.ready && !this.terminating && (this.roundOpen || this.pendingText.length > 0)) {
      const pending = this.armFinish();
      this.flushRequested = true;
      this.pump();
      await Promise.race([pending, delay(CLOSE_DRAIN_MS)]);
    }

    this.flushHeldChunk(true);
    this.releaseFinish();

    await new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, CLOSE_DRAIN_MS);
      ws.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000);
        }
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  /** 统一选项 → 腾讯云 query 参数（Speed / Volume 换算 + extra 透传）。 */
  private extraParams(): Record<string, string | number | boolean | undefined> {
    const opts = this.options;
    const out: Record<string, string | number | boolean | undefined> = {};
    if (opts.speed !== undefined) out.Speed = mapSpeed(opts.speed);
    if (opts.volume !== undefined) out.Volume = clamp((opts.volume - 50) / 5, -10, 10);
    // pitch / language / instructions 在 stream_wsv2 上没有对应参数：静默忽略（能力位已如实上报）。
    for (const [key, value] of Object.entries(opts.extra ?? {})) {
      if (value === undefined) continue;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        out[key] = value;
      }
    }
    return out;
  }
}

/* --------------------------------- 内部类型 -------------------------------- */

interface Sentence {
  id: string;
  index: number;
  text?: string;
  words?: TTSWord[];
}

interface HeldChunk {
  audio: Uint8Array;
  sentence: Sentence;
}

/* --------------------------------- 常量 --------------------------------- */

/** 3022：服务未开通或资源包耗尽；10003：鉴权失败。 */
const TTS_AUTH_CODES = new Set([10003, 3022]);

/**
 * 统一 speed（倍率，1 = 原速）→ 腾讯云 Speed（-2..6）。
 * 文档给出一组点位（0.6→-2、0.8→-1、1→0、1.2→1、1.5→2、2.5→6），点间线性插值。
 */
function mapSpeed(multiplier: number): number {
  const points: Array<[number, number]> = [
    [0.6, -2],
    [0.8, -1],
    [1, 0],
    [1.2, 1],
    [1.5, 2],
    [2.5, 6],
  ];
  if (multiplier <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    if (multiplier <= x1) {
      const value = y0 + ((multiplier - x0) / (x1 - x0)) * (y1 - y0);
      return Math.round(value * 100) / 100;
    }
  }
  return points[points.length - 1][1];
}

/* --------------------------------- 工具 --------------------------------- */

/**
 * 字幕项 → 统一字级时间戳（时间已是毫秒）。
 *
 * 腾讯返回的 BeginIndex / EndIndex 是**整轮文本**的全局字序，这里减去本句首字的索引，
 * 归一化为句内偏移（从 0 开始），与 `TTSWord` 的约定一致。
 */
function toWords(subtitles: any[]): TTSWord[] | undefined {
  let baseIndex: number | undefined;
  for (const item of subtitles) {
    const idx = num(item?.BeginIndex);
    if (idx !== undefined) {
      baseIndex = idx;
      break;
    }
  }

  const words: TTSWord[] = [];
  for (const item of subtitles) {
    const text = String(item?.Text ?? "");
    if (!text) continue;
    const rawBegin = num(item?.BeginIndex);
    const rawEnd = num(item?.EndIndex);
    const beginIndex = rawBegin !== undefined ? rawBegin - (baseIndex ?? 0) : undefined;
    const endIndex = rawEnd !== undefined ? rawEnd - (baseIndex ?? 0) : undefined;
    const beginTime = num(item?.BeginTime);
    const endTime = num(item?.EndTime);
    words.push({
      text,
      ...(beginIndex !== undefined ? { beginIndex } : {}),
      ...(endIndex !== undefined ? { endIndex } : {}),
      ...(beginTime !== undefined ? { beginTime } : {}),
      ...(endTime !== undefined ? { endTime } : {}),
    });
  }
  return words.length > 0 ? words : undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** `buildTencentTTSAuthUrl` 的入参（导出便于测试）。 */
export interface TencentTTSAuthInput {
  appId: string;
  secretId: string;
  secretKey: string;
  sessionId: string;
  voiceType: number;
  codec: "pcm" | "mp3";
  sampleRate: number;
  enableSubtitle: boolean;
  extra?: Record<string, string | number | boolean | undefined>;
  /** 测试用：固定时间戳与有效期。 */
  timestamp?: number;
  expired?: number;
}

/**
 * 构造腾讯云 TTS 的签名 URL。
 *
 * 签名原文 = `GET` + `host/path` + `?<除 Signature 外全部参数按 key 升序、原始值拼接>`
 * （注意与 ASR 不同：**多了 GET 前缀**），HMAC-SHA1(SecretKey) 后 base64，URL 编码后以
 * `Signature` 拼回。
 */
export function buildTencentTTSAuthUrl(baseUrl: string, input: TencentTTSAuthInput): string {
  const now = input.timestamp ?? Math.floor(Date.now() / 1000);
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.extra ?? {})) {
    if (value !== undefined) params[key] = String(value);
  }
  params.Action = "TextToStreamAudioWSv2";
  params.AppId = String(input.appId);
  params.SecretId = input.secretId;
  params.Timestamp = String(now);
  params.Expired = String(input.expired ?? now + SIGN_TTL_SECONDS);
  params.SessionId = input.sessionId;
  params.VoiceType = String(input.voiceType);
  params.Codec = input.codec;
  params.SampleRate = String(input.sampleRate);
  params.EnableSubtitle = input.enableSubtitle ? "True" : "False";

  const sortedKeys = Object.keys(params).sort();
  const signParams = sortedKeys.map((key) => `${key}=${params[key]}`).join("&");
  const parsed = new URL(baseUrl);
  const signature = createHmac("sha1", input.secretKey)
    .update(`GET${parsed.host}${parsed.pathname}?${signParams}`)
    .digest("base64");
  const query = sortedKeys
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`)
    .join("&");
  return `${baseUrl}?${query}&Signature=${encodeURIComponent(signature)}`;
}
