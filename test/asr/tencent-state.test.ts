import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { TencentASRClient, buildTencentASRAuthUrl } from "../../src/asr/adapters/tencent.js";
import type { Transcript } from "../../src/asr/types.js";

function makeClient(extra: Record<string, unknown> = {}): TencentASRClient {
  return new TencentASRClient({
    provider: "tencent",
    appId: "1302501340",
    apiKey: "test-secret-id",
    apiSecret: "test-secret-key",
    ...extra,
  });
}

const onMessage = (client: TencentASRClient, msg: unknown) =>
  (client as any).onMessage(Buffer.from(JSON.stringify(msg)));

test("腾讯云 ASR 签名 URL：参数升序、签名原文为 host/path?k=v、签名 URL-encode", () => {
  const url = buildTencentASRAuthUrl(
    "wss://asr.cloud.tencent.com/asr/v2",
    "1302501340",
    "test-secret-id",
    "test-secret-key",
    { engine_model_type: "16k_zh", voice_format: 1, needvad: 1 },
    { timestamp: 1700000000, expired: 1700003600, nonce: 123456, voiceId: "voice-uuid" },
  );

  const u = new URL(url);
  assert.equal(u.pathname, "/asr/v2/1302501340");
  assert.equal(u.searchParams.get("engine_model_type"), "16k_zh");
  assert.equal(u.searchParams.get("voice_format"), "1");
  assert.equal(u.searchParams.get("voice_id"), "voice-uuid");

  const keys = [...u.searchParams.keys()].filter((k) => k !== "signature");
  assert.deepEqual(keys, [...keys].sort(), "query 参数应按 key 升序");
  assert.equal(keys.at(-1), "voice_id");
  assert.ok(!/[/+=]/.test(url.split("signature=")[1]), "signature 必须 URL-encode");

  const expected = createHmac("sha1", "test-secret-key")
    .update(
      "asr.cloud.tencent.com/asr/v2/1302501340?engine_model_type=16k_zh&expired=1700003600" +
        "&needvad=1&nonce=123456&secretid=test-secret-id&timestamp=1700000000" +
        "&voice_format=1&voice_id=voice-uuid",
    )
    .digest("base64");
  assert.equal(u.searchParams.get("signature"), expected);
});

test("腾讯云 ASR 默认引擎 16k_zh，可切换 Hy-ASR", () => {
  assert.equal((makeClient() as any).engine, "16k_zh");
  assert.equal((makeClient({ engine: "Hy-ASR" }) as any).engine, "Hy-ASR");
});

test("腾讯云 ASR：slice_type 0/1/2 映射为 partial/final，index 转 1-based，同句共享 id", () => {
  const client = makeClient();
  const transcripts: Transcript[] = [];
  client.on("transcript", (t) => transcripts.push(t));

  onMessage(client, {
    code: 0,
    message: "success",
    result: {
      slice_type: 0,
      index: 0,
      start_time: 0,
      end_time: 500,
      voice_text_str: "今天",
    },
  });
  onMessage(client, {
    code: 0,
    result: { slice_type: 1, index: 0, start_time: 0, end_time: 900, voice_text_str: "今天天气" },
  });
  onMessage(client, {
    code: 0,
    result: {
      slice_type: 2,
      index: 0,
      start_time: 0,
      end_time: 1500,
      voice_text_str: "今天天气。",
    },
  });
  onMessage(client, {
    code: 0,
    result: { slice_type: 1, index: 1, start_time: 1600, end_time: 2000, voice_text_str: "第二句" },
  });
  onMessage(client, {
    code: 0,
    result: {
      slice_type: 2,
      index: 1,
      start_time: 1600,
      end_time: 2400,
      voice_text_str: "第二句。",
    },
  });
  onMessage(client, { code: 0, final: 1 });

  assert.deepEqual(
    transcripts.map(({ text, isFinal, id, index, startTime, endTime }) => ({
      text,
      isFinal,
      id,
      index,
      startTime,
      endTime,
    })),
    [
      { text: "今天", isFinal: false, id: "s1", index: 1, startTime: 0, endTime: 500 },
      { text: "今天天气", isFinal: false, id: "s1", index: 1, startTime: 0, endTime: 900 },
      { text: "今天天气。", isFinal: true, id: "s1", index: 1, startTime: 0, endTime: 1500 },
      { text: "第二句", isFinal: false, id: "s2", index: 2, startTime: 1600, endTime: 2000 },
      { text: "第二句。", isFinal: true, id: "s2", index: 2, startTime: 1600, endTime: 2400 },
    ],
  );
});

test("腾讯云 ASR：interimResults=false 时不发中间稿，空文本占位被忽略", () => {
  const client = makeClient({ options: { interimResults: false } });
  const transcripts: Transcript[] = [];
  client.on("transcript", (t) => transcripts.push(t));

  onMessage(client, { code: 0, result: { slice_type: 0, index: 0, voice_text_str: "" } });
  onMessage(client, {
    code: 0,
    result: { slice_type: 1, index: 0, voice_text_str: "今天" },
  });
  onMessage(client, {
    code: 0,
    result: { slice_type: 2, index: 0, voice_text_str: "今天。" },
  });

  assert.deepEqual(
    transcripts.map(({ text, isFinal }) => ({ text, isFinal })),
    [{ text: "今天。", isFinal: true }],
  );
});

test("腾讯云 ASR：4004 资源包耗尽归为 ASRAuthError，4010 归为 ASRProtocolError", () => {
  const client = makeClient();
  const errors: Error[] = [];
  client.on("error", (e) => errors.push(e));

  onMessage(client, { code: 4004, message: "资源包耗尽" });
  onMessage(client, { code: 4010, message: "客户端上传未知文本消息" });

  assert.equal(errors.length, 2);
  assert.equal(errors[0].name, "ASRAuthError");
  assert.equal(errors[1].name, "ASRProtocolError");
});

test("腾讯云 ASR：采样率仅支持 8k/16k，Hy-ASR 仅支持 16k", async () => {
  const badRate = makeClient({ options: { sampleRate: 24000 } });
  await assert.rejects(() => badRate.connect(), /8k \/ 16k/);

  const hy8k = makeClient({ engine: "Hy-ASR", options: { sampleRate: 8000 } });
  await assert.rejects(() => hy8k.connect(), /Hy-ASR/);
});

test("腾讯云 ASR：needvad 默认开启（否则跨句累积、结束才出 final），options.vad=false 才关闭", () => {
  assert.equal((makeClient() as any).buildParams().needvad, "1");
  assert.equal((makeClient({ options: { vad: false } }) as any).buildParams().needvad, "0");
});
