const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const http = require('http');
const express = require('express');
const cors = require('cors');
const { WebSocketServer, WebSocket } = require('ws');
const Y = require('yjs');
const syncProtocol = require('y-protocols/sync');
const awarenessProtocol = require('y-protocols/awareness');
const encoding = require('lib0/encoding');
const decoding = require('lib0/decoding');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { pool, initDB } = require('./db');

const PORT = process.env.PORT || 4000;
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(cors({ origin: process.env.CLIENT_URL || '*' }));
app.use(express.json({ limit: '2mb' }));

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

const rooms = new Map();
const saveTimers = new Map();

async function saveRoomState(roomId, doc) {
  try {
    const update = Buffer.from(Y.encodeStateAsUpdate(doc));
    await pool.query(
      `INSERT INTO room_states (room_id, yjs_state, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (room_id)
       DO UPDATE SET yjs_state = EXCLUDED.yjs_state, updated_at = NOW()`,
      [roomId, update]
    );
    console.log(`Saved room "${roomId}" (${update.length} bytes)`);
  } catch (err) {
    console.error(`Failed to save room "${roomId}":`, err.message);
  }
}

function scheduleSave(roomId, doc) {
  if (saveTimers.has(roomId)) {
    clearTimeout(saveTimers.get(roomId));
  }
  const timer = setTimeout(() => {
    saveTimers.delete(roomId);
    saveRoomState(roomId, doc);
  }, 1500);
  saveTimers.set(roomId, timer);
}

function getOrCreateRoom(roomId) {
  if (rooms.has(roomId)) return rooms.get(roomId);

  const doc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(doc);
  const conns = new Map();

  const room = { doc, awareness, conns, ready: null };

  doc.on('update', (update, origin) => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    const msg = encoding.toUint8Array(encoder);

    conns.forEach((_, client) => {
      if (client !== origin && client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    });

    if (origin !== 'db') {
      scheduleSave(roomId, doc);
    }
  });

  awareness.on('update', ({ added, updated, removed }, origin) => {
    const changedClients = added.concat(updated, removed);
    if (origin && conns.has(origin)) {
      const controlledIds = conns.get(origin);
      added.forEach((id) => controlledIds.add(id));
      removed.forEach((id) => controlledIds.delete(id));
    }
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      encoder,
      awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients)
    );
    const msg = encoding.toUint8Array(encoder);

    conns.forEach((_, client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    });
  });

  room.ready = (async () => {
    try {
      const res = await pool.query(
        'SELECT yjs_state FROM room_states WHERE room_id = $1',
        [roomId]
      );
      if (res.rows[0]?.yjs_state) {
        Y.applyUpdate(doc, new Uint8Array(res.rows[0].yjs_state), 'db');
        console.log(`Loaded room "${roomId}" from Postgres (${res.rows[0].yjs_state.length} bytes)`);
      }
    } catch (err) {
      console.error(`Failed to load room "${roomId}":`, err.message);
    }
  })();

  rooms.set(roomId, room);
  return room;
}

function handleWsMessage(room, conn, data) {
  try {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    const msgType = decoding.readVarUint(decoder);

    if (msgType === MESSAGE_SYNC) {
      const respEncoder = encoding.createEncoder();
      encoding.writeVarUint(respEncoder, MESSAGE_SYNC);
      syncProtocol.readSyncMessage(decoder, respEncoder, room.doc, conn);
      if (encoding.length(respEncoder) > 1 && conn.readyState === WebSocket.OPEN) {
        conn.send(encoding.toUint8Array(respEncoder));
      }
    } else if (msgType === MESSAGE_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(
        room.awareness,
        decoding.readVarUint8Array(decoder),
        conn
      );
    }
  } catch (err) {
    console.error('WS message error:', err.message);
  }
}

wss.on('connection', async (conn, req) => {
  const rawPath = (req.url || '/mirro-demo-room').slice(1).split('?')[0];
  const roomId = decodeURIComponent(rawPath) || 'mirro-demo-room';
  const room = getOrCreateRoom(roomId);

  room.conns.set(conn, new Set());
  const pendingMessages = [];
  let isReady = false;

  conn.on('message', (data) => {
    if (!isReady) {
      pendingMessages.push(data);
      return;
    }
    handleWsMessage(room, conn, data);
  });

  conn.on('close', () => {
    const controlledIds = room.conns.get(conn);
    room.conns.delete(conn);
    if (controlledIds && controlledIds.size > 0) {
      awarenessProtocol.removeAwarenessStates(
        room.awareness,
        Array.from(controlledIds),
        null
      );
    }
    if (room.conns.size === 0) {
      if (saveTimers.has(roomId)) {
        clearTimeout(saveTimers.get(roomId));
        saveTimers.delete(roomId);
      }
      saveRoomState(roomId, room.doc);
    }
  });

  await room.ready;
  isReady = true;

  if (conn.readyState === WebSocket.OPEN) {
    const syncEncoder = encoding.createEncoder();
    encoding.writeVarUint(syncEncoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(syncEncoder, room.doc);
    conn.send(encoding.toUint8Array(syncEncoder));

    const awarenessStates = room.awareness.getStates();
    if (awarenessStates.size > 0) {
      const awEncoder = encoding.createEncoder();
      encoding.writeVarUint(awEncoder, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(
        awEncoder,
        awarenessProtocol.encodeAwarenessUpdate(
          room.awareness,
          Array.from(awarenessStates.keys())
        )
      );
      conn.send(encoding.toUint8Array(awEncoder));
    }
  }

  for (const msg of pendingMessages) {
    handleWsMessage(room, conn, msg);
  }
});

// --- REST API ---
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'mirro-server', timestamp: new Date().toISOString() });
});

app.get('/api/rooms/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT room_id, title, updated_at FROM room_states WHERE room_id = $1',
      [req.params.id]
    );
    if (!rows[0]) return res.json({ room_id: req.params.id, saved: false });
    res.json({ ...rows[0], saved: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/boards/:id/ai', async (req, res) => {
  const { id } = req.params;
  const { action = 'brainstorm', items = [], prompt = '' } = req.body || {};

  let jobId = null;
  try {
    const jobRes = await pool.query(
      'INSERT INTO ai_jobs (room_id, type, status) VALUES ($1, $2, $3) RETURNING id',
      [id, action, 'processing']
    );
    jobId = jobRes.rows[0].id;
  } catch (err) {
    console.warn('ai_jobs insert skipped:', err.message);
  }

  try {
    const boardNotes = items
      .map((i) => i.text)
      .filter(Boolean)
      .join('\n- ');

    let instruction = '';
    if (action === 'summarize') {
      instruction = `Summarize these whiteboard notes concisely and list key action items. Return ONLY valid JSON in this format: {"summary":"...","actions":["...","..."]}.\nNotes:\n- ${boardNotes || prompt || 'Empty board'}`;
    } else if (action === 'cluster') {
      instruction = `Group these whiteboard notes into 2 to 4 meaningful thematic clusters. Return ONLY valid JSON in this format: {"clusters":[{"title":"...","items":["...","..."]}]}.\nNotes:\n- ${boardNotes || prompt || 'Empty board'}`;
    } else {
      instruction = `Generate 5 crisp, creative, actionable brainstorming ideas (each under 18 words) for the topic: "${prompt || boardNotes || 'Product innovation'}". Return ONLY valid JSON in this format: {"ideas":["...","...","...","...","..."]}.`;
    }

    const model = genAI.getGenerativeModel({ model: GEMINI_MODEL });
    const response = await model.generateContent(instruction);
    const rawText = response.response.text().trim();
    const cleaned = rawText
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```\s*$/, '')
      .trim();

    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      parsed = { raw: rawText };
    }

    if (jobId) {
      await pool.query(
        'UPDATE ai_jobs SET status = $1, result = $2 WHERE id = $3',
        ['completed', parsed, jobId]
      );
    }

    res.json({ result: parsed, jobId });
  } catch (err) {
    console.error('AI error:', err.message);
    if (jobId) {
      await pool
        .query('UPDATE ai_jobs SET status = $1, result = $2 WHERE id = $3', [
          'failed',
          { error: err.message },
          jobId,
        ])
        .catch(() => {});
    }
    res.status(500).json({ error: err.message });
  }
});

initDB()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`Mirro Server running on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });