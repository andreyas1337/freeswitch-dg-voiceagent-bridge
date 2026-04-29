'use strict';

require('dotenv').config();

const http = require('http');
const WebSocket = require('ws');

const PORT = parseInt(process.env.PORT || '8080', 10);
const SAMPLE_RATE = parseInt(process.env.SAMPLE_RATE || '16000', 10);
const DG_API_KEY = process.env.DG_API_KEY;
const DG_AGENT_PROMPT = process.env.DG_AGENT_PROMPT || 'You are a helpful voice assistant.';
const DG_AGENT_GREETING = process.env.DG_AGENT_GREETING || '';
const DG_SPEAK_MODEL = process.env.DG_SPEAK_MODEL || 'aura-2-asteria-en';
const DG_THINK_MODEL = process.env.DG_THINK_MODEL || 'gpt-4o-mini';
const DG_WS_URL = 'wss://agent.deepgram.com/v1/agent/converse';

// 20ms of audio at 16kHz 16-bit mono
const CHUNK_BYTES = (SAMPLE_RATE / 1000) * 20 * 2;
// hold 200ms of audio before starting playback to prevent underruns
const WARMUP_CHUNKS = 10;
// send KeepAlive every 10s to prevent idle disconnection
const KEEPALIVE_MS = 10_000;

if (!DG_API_KEY) {
  console.error(JSON.stringify({ ts: new Date().toISOString(), msg: 'DG_API_KEY is required' }));
  process.exit(1);
}

function log(callId, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), call: callId, msg, ...extra }));
}

function buildSettings() {
  const settings = {
    type: 'Settings',
    audio: {
      input: { encoding: 'linear16', sample_rate: SAMPLE_RATE },
      output: { encoding: 'linear16', sample_rate: SAMPLE_RATE, container: 'none' },
    },
    agent: {
      listen: { provider: { type: 'deepgram' } },
      think: {
        provider: { type: 'open_ai', model: DG_THINK_MODEL },
        prompt: DG_AGENT_PROMPT,
      },
      speak: { provider: { type: 'deepgram', model: DG_SPEAK_MODEL } },
    },
  };
  if (DG_AGENT_GREETING) settings.agent.greeting = DG_AGENT_GREETING;
  return settings;
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocket.Server({ server });

wss.on('connection', (fsWs, req) => {
  const url = new URL(req.url, `http://localhost`);
  const callId = url.searchParams.get('uuid') || req.socket.remoteAddress;

  log(callId, 'freeswitch connected');

  let ready = false;
  let earlyAudio = [];
  let audioBuffer = [];
  let playbackInterval = null;
  let formatSent = false;
  let keepAliveInterval = null;

  const dgWs = new WebSocket(DG_WS_URL, {
    headers: { Authorization: `Token ${DG_API_KEY}` },
  });

  function stopPlayback() {
    if (playbackInterval) {
      clearInterval(playbackInterval);
      playbackInterval = null;
    }
    audioBuffer = [];
  }

  function startPlayback() {
    if (playbackInterval) return;
    playbackInterval = setInterval(() => {
      if (audioBuffer.length === 0) {
        clearInterval(playbackInterval);
        playbackInterval = null;
        return;
      }
      if (fsWs.readyState === WebSocket.OPEN) {
        fsWs.send(audioBuffer.shift());
      }
    }, 20);
  }

  function enqueueAgentAudio(buf) {
    if (!formatSent) {
      if (fsWs.readyState === WebSocket.OPEN) {
        fsWs.send(JSON.stringify({ type: 'rawAudio', data: { sampleRate: SAMPLE_RATE } }));
      }
      formatSent = true;
    }
    for (let offset = 0; offset < buf.length; offset += CHUNK_BYTES) {
      audioBuffer.push(buf.slice(offset, offset + CHUNK_BYTES));
    }
    if (audioBuffer.length >= WARMUP_CHUNKS && !playbackInterval) {
      startPlayback();
    }
  }

  function teardown(source) {
    log(callId, 'teardown', { source });
    stopPlayback();
    clearInterval(keepAliveInterval);
    keepAliveInterval = null;
    if (dgWs.readyState === WebSocket.OPEN || dgWs.readyState === WebSocket.CONNECTING) {
      dgWs.close();
    }
    if (fsWs.readyState === WebSocket.OPEN) {
      fsWs.close();
    }
  }

  // FreeSWITCH → Deepgram
  fsWs.on('message', (msg) => {
    if (!(msg instanceof Buffer)) return;
    if (!ready) {
      earlyAudio.push(msg);
      return;
    }
    if (dgWs.readyState === WebSocket.OPEN) {
      dgWs.send(msg);
    }
  });

  fsWs.on('close', (code, reason) => {
    log(callId, 'freeswitch disconnected', { code, reason: reason.toString() });
    teardown('freeswitch');
  });

  fsWs.on('error', (err) => {
    log(callId, 'freeswitch ws error', { error: err.message });
  });

  // Deepgram → FreeSWITCH
  dgWs.on('open', () => {
    log(callId, 'deepgram connected');
    keepAliveInterval = setInterval(() => {
      if (dgWs.readyState === WebSocket.OPEN) {
        dgWs.send(JSON.stringify({ type: 'KeepAlive' }));
      }
    }, KEEPALIVE_MS);
  });

  dgWs.on('message', (data) => {
    // Raw binary = agent audio
    if (data instanceof Buffer) {
      enqueueAgentAudio(data);
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    switch (msg.type) {
      case 'Welcome':
        log(callId, 'welcome received', { request_id: msg.request_id });
        dgWs.send(JSON.stringify(buildSettings()));
        break;

      case 'SettingsApplied':
        log(callId, 'settings applied — session ready');
        ready = true;
        for (const buf of earlyAudio) {
          if (dgWs.readyState === WebSocket.OPEN) dgWs.send(buf);
        }
        earlyAudio = [];
        break;

      case 'UserStartedSpeaking':
        log(callId, 'barge-in — flushing playback buffer');
        stopPlayback();
        break;

      case 'ConversationText':
        log(callId, 'transcript', { role: msg.role, content: msg.content });
        break;

      case 'AgentStartedSpeaking':
        log(callId, 'agent speaking', {
          total_latency: msg.total_latency,
          tts_latency: msg.tts_latency,
          ttt_latency: msg.ttt_latency,
        });
        break;

      case 'AgentAudioDone':
        log(callId, 'agent audio done');
        break;

      case 'Error':
        log(callId, 'deepgram error', { code: msg.code, description: msg.description });
        break;

      case 'Warning':
        log(callId, 'deepgram warning', { code: msg.code, description: msg.description });
        break;
    }
  });

  dgWs.on('close', (code, reason) => {
    log(callId, 'deepgram disconnected', { code, reason: reason.toString() });
    teardown('deepgram');
  });

  dgWs.on('error', (err) => {
    log(callId, 'deepgram ws error', { error: err.message });
  });
});

server.listen(PORT, () => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), msg: `bridge listening`, port: PORT }));
});

function shutdown(sig) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), msg: `${sig} received — shutting down` }));
  server.close(() => process.exit(0));
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
