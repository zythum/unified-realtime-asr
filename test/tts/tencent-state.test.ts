import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { TencentTTSClient, buildTencentTTSAuthUrl } from "../../src/tts/adapters/tencent.js";
import type { TTSChunk } from "../../src/tts/types.js";

/** 状态机单测：注入假 WebSocket，全程不触网。 */

function attachFakeSocket(client: TencentTTSClient) {
  const sent: any[] = [];
  (client as any).ws = {
    readyState: 1,
    send: (data: string) => sent.push(JSON.parse(String(data))),
    close: () => {},
    once: (event: string, cb: () => void) => {
      if (event === "close") cb();
    },
  };
  (client as any).connected = true;
  (client as any).ready = true;
  return {
    sent,
    commands: () => sent.map((f) => [f.action, f.data]),
  };
}

function makeClient(extra: Record<string, unknown> = {}): TencentTTSClient {
  return new TencentTTSClient({
    provider: "tencent",
    appId: "1302501340",
    apiKey: "test-secret-id",
    apiSecret: "test-secret-key",
    options: { voice: "101001", ...extra },
  });
}

const textMsg = (client: TencentTTSClient, msg: unknown) =>
  (client as any).onMessage(Buffer.from(JSON.stringify(msg)), false);
const audioMsg = (client: TencentTTSClient, bytes: number[]) =>
  (client as any).onMessage(Buffer.from(bytes), true);

test("腾讯云 TTS 签名 URL：GET 前缀的 HMAC-SHA1，参数升序，Signature URL-encode", () => {
  const url = buildTencentTTSAuthUrl("wss://tts.cloud.tencent.com/stream_wsv2", {
    appId: "1302501340",
    secretId: "test-secret-id",
    secretKey: "test-secret-key",
    sessionId: "sess-1234",
    voiceType: 101001,
    codec: "pcm",
    sampleRate: 16000,
    enableSubtitle: true,
    timestamp: 1700000000,
    expired: 1700003600,
  });

  const u = new URL(url);
  assert.equal(u.pathname, "/stream_wsv2");
  assert.equal(u.searchParams.get("Action"), "TextToStreamAudioWSv2");
  assert.equal(u.searchParams.get("AppId"), "1302501340");
  assert.equal(u.searchParams.get("Codec"), "pcm");
  assert.equal(u.searchParams.get("EnableSubtitle"), "True");

  const keys = [...u.searchParams.keys()].filter((k) => k !== "Signature");
  assert.deepEqual(keys, [...keys].sort(), "query 参数应按 key 升序");
  assert.ok(!/[/+=]/.test(url.split("Signature=")[1]), "Signature 必须 URL-encode");

  const expected = createHmac("sha1", "test-secret-key")
    .update(
      "GETtts.cloud.tencent.com/stream_wsv2?Action=TextToStreamAudioWSv2&AppId=1302501340" +
        "&Codec=pcm&EnableSubtitle=True&Expired=1700003600&SampleRate=16000" +
        "&SecretId=test-secret-id&SessionId=sess-1234&Timestamp=1700000000&VoiceType=101001",
    )
    .digest("base64");
  assert.equal(u.searchParams.get("Signature"), expected);
});

test("腾讯云 TTS：增量文本按条发 ACTION_SYNTHESIS，flush 发 ACTION_COMPLETE", () => {
  const client = makeClient();
  const { commands } = attachFakeSocket(client);

  client.sendText("第一句，");
  client.sendText("第二句。");
  assert.deepEqual(commands(), [
    ["ACTION_SYNTHESIS", "第一句，"],
    ["ACTION_SYNTHESIS", "第二句。"],
  ]);

  void client.flush();
  assert.deepEqual(commands().at(-1), ["ACTION_COMPLETE", ""]);
});

test("腾讯云 TTS：字幕到达即句尾（压住的一帧标 isFinal），带句文本与逐字时间戳", async () => {
  const client = makeClient();
  attachFakeSocket(client);
  const chunks: TTSChunk[] = [];
  client.on("audio", (c) => chunks.push(c));

  client.sendText("第一句，");
  const flushed = client.flush();

  // 第一句：两帧音频，再收到该句字幕（字幕是句边界）
  audioMsg(client, [1, 2, 3]);
  audioMsg(client, [4, 5]);
  assert.deepEqual(
    chunks.map((c) => ({ bytes: [...c.audio], isFinal: c.isFinal, id: c.id, index: c.index })),
    [{ bytes: [1, 2, 3], isFinal: false, id: "s1", index: 1 }],
    "第一帧先发，最后一帧压住等字幕",
  );

  textMsg(client, {
    code: 0,
    ready: 0,
    final: 0,
    result: {
      subtitles: [
        { Text: "第", BeginTime: 250, EndTime: 400, BeginIndex: 0, EndIndex: 1 },
        { Text: "一", BeginTime: 400, EndTime: 600, BeginIndex: 1, EndIndex: 2 },
        { Text: "句", BeginTime: 600, EndTime: 800, BeginIndex: 2, EndIndex: 3 },
        { Text: "，", BeginTime: 800, EndTime: 900, BeginIndex: 3, EndIndex: 4 },
      ],
    },
  });

  const last = chunks[chunks.length - 1];
  assert.deepEqual(
    {
      bytes: [...last.audio],
      isFinal: last.isFinal,
      id: last.id,
      index: last.index,
      text: last.text,
    },
    { bytes: [4, 5], isFinal: true, id: "s1", index: 1, text: "第一句，" },
  );
  assert.equal(last.format, "pcm");
  assert.equal(last.sampleRate, 16000);
  assert.equal(last.channels, 1);
  assert.deepEqual(last.words, [
    { text: "第", beginIndex: 0, endIndex: 1, beginTime: 250, endTime: 400 },
    { text: "一", beginIndex: 1, endIndex: 2, beginTime: 400, endTime: 600 },
    { text: "句", beginIndex: 2, endIndex: 3, beginTime: 600, endTime: 800 },
    { text: "，", beginIndex: 3, endIndex: 4, beginTime: 800, endTime: 900 },
  ]);

  // 收尾：final=1 唤醒 flush()，连接被判为不可复用
  textMsg(client, { code: 0, final: 1 });
  await flushed;
  assert.equal((client as any).spent, true);
  assert.equal(client.capabilities.sessionReuse, false);
});

test("腾讯云 TTS：第二句使用递增的 id/index", async () => {
  const client = makeClient();
  attachFakeSocket(client);
  const chunks: TTSChunk[] = [];
  client.on("audio", (c) => chunks.push(c));

  client.sendText("一。二。");
  const flushed = client.flush();

  audioMsg(client, [1]);
  textMsg(client, {
    code: 0,
    result: {
      subtitles: [
        { Text: "一", BeginTime: 0, EndTime: 100, BeginIndex: 0, EndIndex: 1 },
        { Text: "。", BeginTime: 100, EndTime: 150, BeginIndex: 1, EndIndex: 2 },
      ],
    },
  });
  audioMsg(client, [2]);
  textMsg(client, {
    code: 0,
    result: {
      subtitles: [
        { Text: "二", BeginTime: 200, EndTime: 300, BeginIndex: 2, EndIndex: 3 },
        { Text: "。", BeginTime: 300, EndTime: 350, BeginIndex: 3, EndIndex: 4 },
      ],
    },
  });
  textMsg(client, { code: 0, final: 1 });
  await flushed;

  assert.deepEqual(
    chunks.map((c) => ({ id: c.id, index: c.index, isFinal: c.isFinal, text: c.text })),
    [
      { id: "s1", index: 1, isFinal: true, text: "一。" },
      { id: "s2", index: 2, isFinal: true, text: "二。" },
    ],
  );
  // 字级索引归一化为句内偏移：第二句的 BeginIndex 2..3 → 0..1
  assert.deepEqual(
    chunks[1].words?.map((w) => ({ text: w.text, beginIndex: w.beginIndex, endIndex: w.endIndex })),
    [
      { text: "二", beginIndex: 0, endIndex: 1 },
      { text: "。", beginIndex: 1, endIndex: 2 },
    ],
  );
});

test("腾讯云 TTS：没有在途音频时收到 subtitles 会被忽略（不凭空递增句序号）", () => {
  const client = makeClient();
  attachFakeSocket(client);
  const chunks: TTSChunk[] = [];
  client.on("audio", (c) => chunks.push(c));

  textMsg(client, {
    code: 0,
    result: { subtitles: [{ Text: "孤儿", BeginTime: 0, EndTime: 100 }] },
  });

  assert.equal(chunks.length, 0);
  assert.equal((client as any).sentenceSeq, 0);
  assert.equal((client as any).activeSentence, null);
});

test("腾讯云 TTS：3022（资源包耗尽）归为 TTSAuthError，并释放 flush()", async () => {
  const client = makeClient();
  attachFakeSocket(client);
  const errors: Error[] = [];
  client.on("error", (e) => errors.push(e));

  client.sendText("你好");
  const flushed = client.flush();
  textMsg(client, { code: 3022, message: "The resource pack allowance has been exhausted" });
  await flushed;

  assert.equal(errors.length, 1);
  assert.equal(errors[0].name, "TTSAuthError");
});

test("腾讯云 TTS：缺少或非法 voice 时 connect() 明确报错；格式仅 pcm/mp3", async () => {
  const missing = new TencentTTSClient({
    provider: "tencent",
    appId: "a",
    apiKey: "id",
    apiSecret: "key",
  });
  await assert.rejects(() => missing.connect(), /voice/);

  const invalid = new TencentTTSClient({
    provider: "tencent",
    appId: "a",
    apiKey: "id",
    apiSecret: "key",
    options: { voice: "zh_female" },
  });
  await assert.rejects(() => invalid.connect(), /数字音色 ID/);

  const badFormat = new TencentTTSClient({
    provider: "tencent",
    appId: "a",
    apiKey: "id",
    apiSecret: "key",
    options: { voice: "101001", format: "opus" },
  });
  await assert.rejects(() => badFormat.connect(), /pcm \/ mp3/);
});

test("腾讯云 TTS：本轮结束后 close() 仍补发一次 close(1000)；未连接不补发", async () => {
  const never = makeClient();
  const neverCloses: unknown[] = [];
  never.on("close", (info) => neverCloses.push(info));
  await never.close();
  assert.deepEqual(neverCloses, [], "未连接过时 close() 不应凭空发 close 事件");

  const client = makeClient();
  attachFakeSocket(client);
  const closes: unknown[] = [];
  client.on("close", (info) => closes.push(info));

  textMsg(client, { code: 0, final: 1 });
  assert.equal((client as any).spent, true);

  await client.close();
  assert.deepEqual(closes, [{ code: 1000 }], "本轮已结束的连接在 close() 时应补发主动关闭事件");
});
