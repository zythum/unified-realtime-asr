import WebSocket from "ws";
import { createHmac, randomUUID } from "node:crypto";
import { BaseRealtimeASRClient } from "../realtime-asr-client.js";
import { ASRAuthError, ASRConnectionError, ASRProtocolError, ASRError } from "../../core/errors.js";
import type { TencentASRConfig } from "../types.js";

const DEFAULT_URL = "wss://asr.cloud.tencent.com/asr/v2";
const DEFAULT_ENGINE = "16k_zh";
/** 签名有效期（秒）：文档要求小于 90 天，1 小时足够握手。 */
const SIGN_TTL_SECONDS = 3600;
/** 主动结束后等服务端排空上限。 */
const CLOSE_DRAIN_MS = 3000;

/**
 * 腾讯云实时语音识别（WebSocket 接口 v2）适配器。
 *
 * 参考文档：https://cloud.tencent.com/document/product/1093/48982
 *
 * 协议要点（均为实测确认）：
 * - 端点 `wss://asr.cloud.tencent.com/asr/v2/<appid>?<params>&signature=...`，
 *   签名 = HMAC-SHA1(SecretKey, `host/path?<按 key 升序的原始 k=v 串>`) 的 base64，
 *   再 URL-encode 拼回 query。
 * - 音频直接发裸 PCM binary（本库已统一转 16-bit LE PCM，故 `voice_format=1`）；
 *   结束发文本帧 `{"type":"end"}`（**不是**讯飞的 `{end:true}`）。
 * - 结果在 `result` 里：`slice_type` 0=开始 / 1=中间稿 / 2=定稿，`index` 是 0-based
 *   句序号、`voice_text_str` 是文本、`start_time` / `end_time` 为毫秒；全部结束时回
 *   `final=1`。
 * - 引擎由 `engine_model_type` 选择：默认 `16k_zh`（中文通用）；`Hy-ASR` 是混元 ASR 3.0
 *   （大模型 2.0 计费，仅 16k 单声道 PCM、单次 ≤ 5 分钟，且文档支持列表中不含
 *   `word_info` / `vad_silence_time` / `max_speak_time` 等参数）。
 */
export class TencentASRClient extends BaseRealtimeASRClient {
  private readonly appId: string;
  private readonly secretId: string;
  private readonly secretKey: string;
  private readonly url: string;
  private readonly engine: string;
  private ws?: WebSocket;
  private voiceId = "";
  private audioSent = false;
  private endSent = false;
  private fallbackSeq = 0;
  private finalResolve?: () => void;

  constructor(config: TencentASRConfig) {
    super(config.options);
    this.appId = config.appId;
    this.secretId = config.apiKey;
    this.secretKey = config.apiSecret;
    this.url = config.url ?? DEFAULT_URL;
    this.engine = config.engine?.trim() || DEFAULT_ENGINE;
  }

  get provider(): string {
    return "tencent";
  }

  protected async connectImpl(): Promise<void> {
    const sampleRate = this.options.sampleRate ?? 16000;
    if (sampleRate !== 8000 && sampleRate !== 16000) {
      throw new ASRError(
        `腾讯云 ASR 仅支持 8k / 16k 输入采样率，收到: ${sampleRate}`,
        "unsupported-sample-rate",
      );
    }
    // Hy-ASR（混元 ASR 3.0）文档明确仅支持 16k 单声道 PCM。
    if (this.engine === "Hy-ASR" && sampleRate !== 16000) {
      throw new ASRError(
        `腾讯云 Hy-ASR 仅支持 16k 单声道 PCM 输入，收到: ${sampleRate}`,
        "unsupported-sample-rate",
      );
    }

    this.voiceId = randomUUID();
    this.audioSent = false;
    this.endSent = false;
    this.finalResolve = undefined;

    const wsUrl = buildTencentASRAuthUrl(
      this.url,
      this.appId,
      this.secretId,
      this.secretKey,
      this.buildParams(),
      {
        timestamp: Math.floor(Date.now() / 1000),
        expired: Math.floor(Date.now() / 1000) + SIGN_TTL_SECONDS,
        nonce: Math.floor(Math.random() * 1e9),
        voiceId: this.voiceId,
      },
    );
    this.ws = new WebSocket(wsUrl);

    await new Promise<void>((resolve, reject) => {
      const ws = this.ws;
      if (!ws) return reject(new ASRAuthError("WebSocket 未初始化", "ws"));

      ws.on("open", () => {
        this.emitOpen();
        resolve();
      });
      ws.on("message", (data) => this.onMessage(data));
      ws.on("error", (err) => this.emitError(new ASRConnectionError("WebSocket 错误", "ws", err)));
      ws.on("close", (code, reason) => this.handleDisconnect(code, reason?.toString()));
      ws.on("unexpected-response", (_req, res) => {
        const status = res.statusCode ?? 0;
        reject(
          status === 401 || status === 403
            ? new ASRAuthError(`握手失败：HTTP ${status}`, "handshake")
            : new ASRConnectionError(`握手失败：HTTP ${status}`, "handshake"),
        );
      });
    });
  }

  protected sendAudioImpl(pcm: Uint8Array): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    this.audioSent = true;
    ws.send(pcm);
  }

  protected async closeImpl(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;

    try {
      if (ws.readyState === WebSocket.OPEN && this.audioSent && !this.endSent) {
        this.endSent = true;
        ws.send(JSON.stringify({ type: "end" }));
      }
    } catch {
      /* ignore */
    }

    // 结束帧发出后服务端还会回剩余结果与 final=1；等它排空再关，避免截断 final。
    if (this.endSent && ws.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        this.finalResolve = resolve;
        const timer = setTimeout(() => {
          this.finalResolve = undefined;
          resolve();
        }, CLOSE_DRAIN_MS);
        timer.unref?.();
      });
    }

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

  /** 组装非凭证类 query 参数（凭证由 buildTencentASRAuthUrl 补）。 */
  private buildParams(): Record<string, string | number | undefined> {
    const opts = this.options;
    const params: Record<string, string | number | undefined> = {
      engine_model_type: this.engine,
      // BaseRealtimeASRClient 已把所有输入归一化成 16-bit LE PCM。
      voice_format: "1",
      // 默认必须开启 VAD（1）：关闭时服务端不做断句，partial 会跨句累积、index 恒为 0，
      // 直到结束才给出一条包含全文的 final（UI 会表现为「final 删前文 / 结束时冒出一堆字」）。
      // 只有调用方显式 options.vad=false 时才关闭。
      needvad: opts.vad === false ? "0" : "1",
    };
    if (opts.punctuation === false) params.filter_punc = "1";
    if (opts.enableConfusion === false) params.convert_num_mode = "0";
    if (opts.sampleRate === 8000) params.input_sample_rate = "8000";
    // 私有参数透传（hotword_list / word_info / vad_silence_time / max_speak_time …）。
    for (const [key, value] of Object.entries(opts.extra ?? {})) {
      if (value === undefined) continue;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        params[key] = typeof value === "boolean" ? (value ? "1" : "0") : value;
      }
    }
    return params;
  }

  private onMessage(data: WebSocket.RawData): void {
    let msg: any;
    try {
      msg = JSON.parse(data.toString());
    } catch (err) {
      this.emitError(new ASRProtocolError("无法解析腾讯云 ASR 响应 JSON", undefined, err));
      return;
    }

    const code = Number(msg?.code ?? 0);
    if (code !== 0) {
      this.emitError(tencentASRError(code, String(msg?.message ?? "")));
      return;
    }

    const result = msg?.result;
    if (result && typeof result === "object") this.handleResult(result, msg);

    if (Number(msg?.final) === 1) {
      const resolve = this.finalResolve;
      this.finalResolve = undefined;
      resolve?.();
    }
  }

  private handleResult(result: any, raw: unknown): void {
    const text = typeof result.voice_text_str === "string" ? result.voice_text_str : "";
    if (!text) return; // filter_empty_result=0 时的空占位（slice_type=0 可能无文本）

    const sliceType = Number(result.slice_type);
    const isFinal = sliceType === 2;
    if (!isFinal && this.options.interimResults === false) return;

    const rawIndex = numberOrUndefined(result.index);
    let index: number;
    if (rawIndex !== undefined) {
      index = rawIndex + 1; // 腾讯是 0-based 句序号，本库 index 为 1-based
    } else if (isFinal) {
      index = ++this.fallbackSeq;
    } else {
      index = this.fallbackSeq + 1;
    }

    const startTime = numberOrUndefined(result.start_time);
    const endTime = numberOrUndefined(result.end_time);

    this.emitTranscript({
      text,
      isFinal,
      id: `s${index}`,
      index,
      ...(startTime !== undefined ? { startTime } : {}),
      ...(endTime !== undefined ? { endTime } : {}),
      raw,
    });
  }
}

/** 腾讯云 ASR 错误码 → 统一错误族。4002 鉴权、4003 未开通、4004 资源包、4005 欠费归为鉴权/配额类。 */
const ASR_AUTH_CODES = new Set([4002, 4003, 4004, 4005]);

function tencentASRError(code: number, message: string): ASRAuthError | ASRProtocolError {
  const detail = `腾讯云 ASR 错误 ${code}${message ? `: ${message}` : ""}`;
  return ASR_AUTH_CODES.has(code)
    ? new ASRAuthError(detail, String(code))
    : new ASRProtocolError(detail, String(code));
}

/** 握手参数（时间戳 / 有效期 / nonce / voice_id）。导出便于测试。 */
export interface TencentASRAuthOptions {
  timestamp: number;
  expired: number;
  nonce: number;
  voiceId: string;
}

/**
 * 构造腾讯云 ASR 的签名 URL。
 *
 * 签名原文 = `host/path?<除 signature 外全部参数按 key 升序、原始值拼接>`（不含 `wss://`），
 * HMAC-SHA1(SecretKey) 后 base64，做 URL 编码后作为 `signature` 拼回。
 */
export function buildTencentASRAuthUrl(
  baseUrl: string,
  appId: string,
  secretId: string,
  secretKey: string,
  extra: Record<string, string | number | undefined>,
  auth: TencentASRAuthOptions,
): string {
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) params[key] = String(value);
  }
  // 凭证类参数后写，避免被 extra 覆盖。
  params.secretid = secretId;
  params.timestamp = String(auth.timestamp);
  params.expired = String(auth.expired);
  params.nonce = String(auth.nonce);
  params.voice_id = auth.voiceId;

  const sortedKeys = Object.keys(params).sort();
  const base = `${baseUrl.replace(/\/+$/, "")}/${encodeURIComponent(appId)}`;
  const parsed = new URL(base);
  const signSource = `${parsed.host}${parsed.pathname}?${sortedKeys
    .map((key) => `${key}=${params[key]}`)
    .join("&")}`;
  const signature = createHmac("sha1", secretKey).update(signSource).digest("base64");
  const query = sortedKeys
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`)
    .join("&");
  return `${base}?${query}&signature=${encodeURIComponent(signature)}`;
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}
