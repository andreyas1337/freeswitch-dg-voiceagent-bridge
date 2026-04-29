# FreeSWITCH ↔ Deepgram Voice Agent Bridge

A WebSocket bridge that connects FreeSWITCH to [Deepgram's Voice Agent API](https://developers.deepgram.com/docs/voice-agent), enabling AI-powered voice agents on SIP calls.

## How it works

```
SIP caller → FreeSWITCH
                   ↓  mod_audio_stream (raw PCM, WebSocket)
              Node.js Bridge  ← this repo
                   ↓  wss://agent.deepgram.com/v1/agent/converse
              Deepgram Voice Agent API
```

FreeSWITCH answers inbound SIP calls and streams raw PCM audio to this bridge over a local WebSocket connection. The bridge relays that audio to Deepgram's Voice Agent API and returns agent audio back to FreeSWITCH in real time.

Features:
- Raw binary audio relay in both directions — no encode/decode overhead
- Proper connection sequencing (`Welcome` → `Settings` → `SettingsApplied` → stream)
- Barge-in support: agent playback stops immediately when the user speaks
- 200ms warmup buffer to prevent audio underruns
- Periodic `KeepAlive` to prevent idle disconnection
- Structured JSON logging with per-call IDs
- `/health` endpoint for container health checks

## Prerequisites

- Docker and Docker Compose
- A [Deepgram account](https://console.deepgram.com) with an API key
- FreeSWITCH with `mod_audio_stream` enabled

## Quick start

### 1. Configure environment

```bash
cp .env.example .env
```

Edit `.env` and set at minimum:

```
DG_API_KEY=your_deepgram_api_key_here
```

### 2. Start the bridge

```bash
docker compose up -d --build
```

The bridge listens on port `8080` (WebSocket + `/health`).

### 3. Configure FreeSWITCH

Add a dialplan extension that routes calls to the bridge. Replace `9999` with your target extension and update the IP address to match your deployment.

```xml
<extension name="dg-voice-agent">
  <condition field="destination_number" expression="^9999$">
    <action application="set" data="STREAM_SAMPLE_RATE=16000"/>
    <action application="set" data="api_on_answer=uuid_audio_stream ${uuid} start ws://127.0.0.1:8080 mono 16k"/>
    <action application="answer"/>
    <action application="park"/>
  </condition>
</extension>
```

> Use `127.0.0.1` if FreeSWITCH and the bridge run on the same host, or the bridge container's IP/hostname if they're on separate hosts.

## Configuration

All settings are controlled via environment variables.

| Variable | Required | Default | Description |
|----------|:--------:|---------|-------------|
| `DG_API_KEY` | Yes | — | Deepgram API key |
| `DG_AGENT_PROMPT` | No | `You are a helpful voice assistant.` | System prompt for the agent |
| `DG_AGENT_GREETING` | No | _(none)_ | What the agent says when the call connects |
| `DG_SPEAK_MODEL` | No | `aura-2-asteria-en` | Deepgram TTS voice model |
| `DG_THINK_MODEL` | No | `gpt-4o-mini` | LLM model used for agent reasoning |
| `PORT` | No | `8080` | Port for WebSocket connections and `/health` |
| `SAMPLE_RATE` | No | `16000` | Audio sample rate in Hz — must match FreeSWITCH config |

Available TTS voice models: [Deepgram Aura voices](https://developers.deepgram.com/docs/tts-models)

## Logs

The bridge emits structured JSON logs to stdout:

```json
{"ts":"2026-04-29T12:00:00.000Z","call":"10.0.0.1","msg":"freeswitch connected"}
{"ts":"2026-04-29T12:00:00.050Z","call":"10.0.0.1","msg":"deepgram connected"}
{"ts":"2026-04-29T12:00:00.100Z","call":"10.0.0.1","msg":"welcome received","request_id":"abc123"}
{"ts":"2026-04-29T12:00:00.150Z","call":"10.0.0.1","msg":"settings applied — session ready"}
{"ts":"2026-04-29T12:00:05.200Z","call":"10.0.0.1","msg":"transcript","role":"user","content":"Hello"}
{"ts":"2026-04-29T12:00:05.800Z","call":"10.0.0.1","msg":"agent speaking","total_latency":0.6}
{"ts":"2026-04-29T12:00:10.000Z","call":"10.0.0.1","msg":"barge-in — flushing playback buffer"}
```

```bash
docker compose logs -f
```

## Architecture notes

**Connection sequencing** — The bridge holds any audio received from FreeSWITCH until Deepgram confirms `SettingsApplied`. This prevents sending audio before the session is ready while still capturing the first few frames that arrive during the handshake.

**Barge-in** — When Deepgram sends `UserStartedSpeaking`, the outbound audio buffer is cleared and playback stops immediately, so the agent doesn't keep talking over the caller.

**Audio pacing** — Agent audio is chunked into 640-byte (20ms) segments and dripped back to FreeSWITCH on a 20ms timer. Playback starts after a 200ms warmup to absorb network jitter without audible gaps.

## Troubleshooting

**Bridge starts but FreeSWITCH can't connect** — Check that port 8080 is reachable from the FreeSWITCH host and that `mod_audio_stream` is loaded (`load mod_audio_stream` in `modules.conf.xml`).

**Audio is one-way (caller hears nothing)** — Verify the `rawAudio` format message is being accepted by FreeSWITCH. Check `STREAM_SAMPLE_RATE` matches `SAMPLE_RATE` in `.env`.

**Deepgram connection errors** — Confirm `DG_API_KEY` is valid and the account has Voice Agent access. Check the `Error` log entries for the specific error code.
