const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const http = require('http');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { WebSocketServer } = require('ws');
const Y = require('yjs');
const syncProtocol = require('y-protocols/sync');
const awarenessProtocol = require('y-protocols/awareness');
const encoding = require('lib0/encoding');
const decoding = require('lib0/decoding');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { pool, initDB } = require('./db');

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 4000;
const JWT_SECRET = process.env.JWT_SECRET || 'mirro_super_secret_key_2026';
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// --- AUTH MIDDLEWARE ---
function authMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    req.user = jwt.verify(header.split(' ')[1], JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

// --- HEALTH & TEST HOOKS ---
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'mirro-server', timestamp: new Date().toISOString() });
});

app.get('/api/test/status', async (req, res) => {
  const boards = await pool.query('SELECT COUNT(*) FROM boards');
  res.json({ ok: true, activeRooms: rooms.size, totalBoards: Number(boards.rows[0].count) });
});

// --- AUTH ROUTES ---
app.post('/api/auth/register', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'All fields required' });
  try {
    const hash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      'INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, name, email',
      [name, email.toLowerCase(), hash]
    );
    const user = result.rows[0];
    const token = jwt.sign({ id: user.id, name: user.name, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({ user, token });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Email already exists' });
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email?.toLowerCase()]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const token = jwt.sign({ id: user.id, name: user.name, email: user.email }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ user: { id: user.id, name: user.name, email: user.email }, token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- BOARDS CRUD ---
app.get('/api/boards', authMiddleware, async (req, res) => {
  const result = await pool.query(
    'SELECT id, title, created_at, updated_at FROM boards WHERE owner_id = $1 ORDER BY updated_at DESC',
    [req.user.id]
  );
  res.json(result.rows);
});

app.post('/api/boards', authMiddleware, async (req, res) => {
  const title = req.body.title || 'Untitled Board';
  const result = await pool.query(
    'INSERT INTO boards (title, owner_id) VALUES ($1, $2) RETURNING id, title, created_at, updated_at',
    [title, req.user.id]
  );
  res.status(201).json(result.rows[0]);
});

app.delete('/api/boards/:id', authMiddleware, async (req, res) => {
  await pool.query('DELETE FROM boards WHERE id = $1 AND owner_id = $2', [req.params.id, req.user.id]);
  res.json({ deleted: true });
});

// --- AI FACILITATOR ROUTE ---
app.post('/api/boards/:id/ai', async (req, res) => {
  const { id } = req.params;
  const { action = 'summarize', items = [], prompt = '' } = req.body;

  try {
    let jobId = null;
    try {
      const jobRes = await pool.query("INSERT INTO ai_jobs (board_id, type, status) VALUES ($1, $2, $3) RETURNING id", [id, action, "processing"]);
      jobId = jobRes.rows[0].id;
    } catch {}

    const model = genAI.getGenerativeModel({ model: 'gemini-3.5-flash-lite' });
    const contextText = items.map((it, i) => `${i + 1}. [${it.type || 'note'}] ${it.text || ''}`).join('\n');

    const systemPrompt =
      action === 'cluster'
        ? `Group these whiteboard sticky notes into 2-4 clear themes. Return JSON: { "clusters": [{ "title": "...", "items": ["..."] }] }.\nNotes:\n${contextText}`
        : action === 'brainstorm'
        ? `Generate 5 fresh, creative sticky note ideas based on this topic/board: "${prompt}". Return JSON: { "ideas": ["idea 1", "idea 2", ...] }.\nExisting notes:\n${contextText}`
        : `Summarize this collaborative whiteboard into key takeaways and next action items. Return JSON: { "summary": "...", "actions": ["..."] }.\nNotes:\n${contextText}`;

    const aiResult = await model.generateContent(systemPrompt);
    const rawText = aiResult.response.text();

    let parsed;
    try {
      const cleaned = rawText.replace(/```json|```/g, '').trim();
      parsed = JSON.parse(cleaned);
    } catch {
      parsed = { raw: rawText };
    }

    if (jobId) await pool.query("UPDATE ai_jobs SET status = $1, result = $2 WHERE id = $3", ["completed", parsed, jobId]);
    res.json({ jobId, status: 'completed', result: parsed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- YJS REALTIME WEBSOCKET SERVER ---
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const rooms = new Map(); // boardId -> { doc, awareness, conns, saveTimer }

async function getRoom(boardId) {
  if (rooms.has(boardId)) return rooms.get(boardId);

  const doc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(doc);

  // Load persisted state from Neon Postgres if exists
  try {
    const res = await pool.query('SELECT yjs_state FROM boards WHERE id = $1', [boardId]);
    if (res.rows[0]?.yjs_state) {
      Y.applyUpdate(doc, new Uint8Array(res.rows[0].yjs_state));
    }
  } catch (e) {
    console.warn(`Board ${boardId} state load skipped:`, e.message);
  }

  const room = { doc, awareness, conns: new Set(), saveTimer: null };
  rooms.set(boardId, room);

  doc.on('update', (update, origin) => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    const msg = encoding.toUint8Array(encoder);

    room.conns.forEach((conn) => {
      if (conn !== origin && conn.readyState === 1) conn.send(msg);
    });

    // Debounced auto-save to Postgres (every 2 seconds)
    clearTimeout(room.saveTimer);
    room.saveTimer = setTimeout(async () => {
      try {
        const state = Buffer.from(Y.encodeStateAsUpdate(doc));
        await pool.query('UPDATE boards SET yjs_state = $1, updated_at = NOW() WHERE id = $2', [state, boardId]);
      } catch (e) {
        console.warn('Auto-save skipped:', e.message);
      }
    }, 2000);
  });

  awareness.on('update', ({ added, updated, removed }, origin) => {
    const changed = added.concat(updated, removed);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, changed));
    const msg = encoding.toUint8Array(encoder);

    room.conns.forEach((conn) => {
      if (conn !== origin && conn.readyState === 1) conn.send(msg);
    });
  });

  return room;
}

wss.on('connection', async (conn, req) => {
  const boardId = (req.url || '/default').replace(/^\/+/, '').split('?')[0] || 'default';
  const room = await getRoom(boardId);
  room.conns.add(conn);

  // Send initial sync step 1
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  syncProtocol.writeSyncStep1(encoder, room.doc);
  conn.send(encoding.toUint8Array(encoder));

  // Send current awareness states (cursors)
  const states = room.awareness.getStates();
  if (states.size > 0) {
    const awEncoder = encoding.createEncoder();
    encoding.writeVarUint(awEncoder, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(awEncoder, awarenessProtocol.encodeAwarenessUpdate(room.awareness, Array.from(states.keys())));
    conn.send(encoding.toUint8Array(awEncoder));
  }

  conn.on('message', (data) => {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    const msgType = decoding.readVarUint(decoder);

    if (msgType === MESSAGE_SYNC) {
      const respEncoder = encoding.createEncoder();
      encoding.writeVarUint(respEncoder, MESSAGE_SYNC);
      syncProtocol.readSyncMessage(decoder, respEncoder, room.doc, conn);
      if (encoding.length(respEncoder) > 1) {
        conn.send(encoding.toUint8Array(respEncoder));
      }
    } else if (msgType === MESSAGE_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(room.awareness, decoding.readVarUint8Array(decoder), conn);
    }
  });

  conn.on('close', () => {
    room.conns.delete(conn);
  });
});

// --- START SERVER ---
initDB().then(() => {
  server.listen(PORT, () => {
    console.log(`🚀 Mirro Server running on http://localhost:${PORT}`);
  });
});
