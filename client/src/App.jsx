import React, { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { IndexeddbPersistence } from 'y-indexeddb';
import {
  MousePointer2, Hand, StickyNote, Pen, Square,
  Sparkles, Trash2, Plus, Minus, Users, Share2, X, Loader2, Check
} from 'lucide-react';

const COLORS = ['#FEF08A', '#FBCFE8', '#BAE6FD', '#BBF7D0', '#FED7AA'];
const CURSOR_COLORS = ['#EF4444', '#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EC4899'];

function getRoomFromUrl() {
  const params = new URLSearchParams(window.location.search);
  let room = params.get('room');
  if (!room) {
    room = 'mirro-demo-room';
    window.history.replaceState({}, '', `?room=${room}`);
  }
  return room;
}

export default function App() {
  const [roomId] = useState(getRoomFromUrl);
  const [userName] = useState(() => `User-${Math.floor(100 + Math.random() * 900)}`);
  const [userColor] = useState(() => CURSOR_COLORS[Math.floor(Math.random() * CURSOR_COLORS.length)]);

  const [tool, setTool] = useState('select');
  const [items, setItems] = useState([]);
  const [strokes, setStrokes] = useState([]);
  const [cursors, setCursors] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [copied, setCopied] = useState(false);

  const [camera, setCamera] = useState({ x: 0, y: 0, zoom: 1 });
  const isPanning = useRef(false);
  const panStart = useRef({ x: 0, y: 0 });
  const draggingItem = useRef(null);
  const currentStroke = useRef(null);
  const [draftStroke, setDraftStroke] = useState(null);

  const [aiOpen, setAiOpen] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiResult, setAiResult] = useState(null);

  const yItemsRef = useRef(null);
  const yStrokesRef = useRef(null);
  const providerRef = useRef(null);

  useEffect(() => {
    const ydoc = new Y.Doc();
    const idb = new IndexeddbPersistence(`mirro-${roomId}`, ydoc);
    const provider = new WebsocketProvider('ws://localhost:4000', roomId, ydoc);
    providerRef.current = provider;

    const yItems = ydoc.getMap('items');
    const yStrokes = ydoc.getArray('strokes');
    yItemsRef.current = yItems;
    yStrokesRef.current = yStrokes;

    const syncItems = () => setItems(Array.from(yItems.values()));
    const syncStrokes = () => setStrokes(yStrokes.toArray());

    yItems.observe(syncItems);
    yStrokes.observe(syncStrokes);
    syncItems();
    syncStrokes();

    provider.awareness.setLocalStateField('user', { name: userName, color: userColor });

    const onAwareness = () => {
      const states = Array.from(provider.awareness.getStates().entries())
        .filter(([clientId]) => clientId !== ydoc.clientID)
        .map(([clientId, state]) => ({ clientId, ...state }))
        .filter((s) => s.cursor && s.user);
      setCursors(states);
    };
    provider.awareness.on('change', onAwareness);

    return () => {
      provider.awareness.off('change', onAwareness);
      provider.destroy();
      idb.destroy();
      ydoc.destroy();
    };
  }, [roomId, userName, userColor]);

  const toCanvas = (clientX, clientY) => ({
    x: (clientX - camera.x) / camera.zoom,
    y: (clientY - camera.y) / camera.zoom,
  });

  const addItem = (type, x, y, text = '') => {
    const id = crypto.randomUUID();
    const item = {
      id,
      type,
      x,
      y,
      w: type === 'sticky' ? 200 : 180,
      h: type === 'sticky' ? 160 : 120,
      color: type === 'sticky' ? COLORS[Math.floor(Math.random() * COLORS.length)] : '#E0E7FF',
      text: text || (type === 'sticky' ? 'Double-click to edit...' : 'Shape'),
    };
    yItemsRef.current?.set(id, item);
    setSelectedId(id);
    setTool('select');
  };

  const updateItem = (id, patch) => {
    const existing = yItemsRef.current?.get(id);
    if (existing) yItemsRef.current.set(id, { ...existing, ...patch });
  };

  const deleteSelected = () => {
    if (selectedId) {
      yItemsRef.current?.delete(selectedId);
      setSelectedId(null);
    }
  };

  const handlePointerDown = (e) => {
    if (e.target.closest('.ui-panel')) return;
    const pt = toCanvas(e.clientX, e.clientY);

    if (tool === 'pan' || e.button === 1) {
      isPanning.current = true;
      panStart.current = { x: e.clientX - camera.x, y: e.clientY - camera.y };
      return;
    }

    if (tool === 'sticky') {
      addItem('sticky', pt.x - 100, pt.y - 80);
      return;
    }

    if (tool === 'rect') {
      addItem('rect', pt.x - 90, pt.y - 60);
      return;
    }

    if (tool === 'pen') {
      currentStroke.current = { id: crypto.randomUUID(), color: '#1E293B', points: [pt] };
      setDraftStroke(currentStroke.current);
      return;
    }

    setSelectedId(null);
  };

  const handlePointerMove = (e) => {
    const pt = toCanvas(e.clientX, e.clientY);
    providerRef.current?.awareness.setLocalStateField('cursor', pt);

    if (isPanning.current) {
      setCamera((c) => ({ ...c, x: e.clientX - panStart.current.x, y: e.clientY - panStart.current.y }));
      return;
    }

    if (draggingItem.current) {
      const { id, offsetX, offsetY } = draggingItem.current;
      updateItem(id, { x: pt.x - offsetX, y: pt.y - offsetY });
      return;
    }

    if (currentStroke.current) {
      currentStroke.current = {
        ...currentStroke.current,
        points: [...currentStroke.current.points, pt],
      };
      setDraftStroke(currentStroke.current);
    }
  };

  const handlePointerUp = () => {
    isPanning.current = false;
    draggingItem.current = null;
    if (currentStroke.current) {
      if (currentStroke.current.points.length > 1) {
        yStrokesRef.current?.push([currentStroke.current]);
      }
      currentStroke.current = null;
      setDraftStroke(null);
    }
  };

  const handleWheel = (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.08 : 0.92;
    setCamera((c) => ({ ...c, zoom: Math.min(3, Math.max(0.3, c.zoom * factor)) }));
  };

  const runAI = async (action) => {
    setAiLoading(true);
    setAiResult(null);
    try {
      const res = await fetch(`http://localhost:4000/api/boards/${roomId}/ai`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, items, prompt: aiPrompt }),
      });
      const data = await res.json();
      setAiResult({ action, ...(data.result || data) });
    } catch (err) {
      setAiResult({ error: err.message });
    } finally {
      setAiLoading(false);
    }
  };

  const addIdeasToBoard = (ideas = []) => {
    ideas.forEach((idea, idx) => {
      addItem('sticky', 120 + (idx % 3) * 230, 120 + Math.floor(idx / 3) * 190, idea);
    });
  };

  const copyShareLink = () => {
    navigator.clipboard.writeText(window.location.href);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const pointsToPath = (pts) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');

  return (
    <div
      className="relative w-screen h-screen bg-slate-50 overflow-hidden select-none"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onWheel={handleWheel}
      style={{
        cursor: tool === 'pan' ? 'grab' : tool === 'pen' ? 'crosshair' : 'default',
        backgroundImage: 'radial-gradient(#cbd5e1 1px, transparent 1px)',
        backgroundSize: `${24 * camera.zoom}px ${24 * camera.zoom}px`,
        backgroundPosition: `${camera.x}px ${camera.y}px`,
      }}
    >
      {/* Top Bar */}
      <div className="ui-panel fixed top-4 left-4 right-4 z-30 flex items-center justify-between pointer-events-none">
        <div className="pointer-events-auto flex items-center gap-3 bg-white/95 backdrop-blur px-4 py-2 rounded-xl shadow-sm border border-slate-200">
          <div className="w-7 h-7 rounded-lg bg-indigo-600 text-white font-bold flex items-center justify-center text-sm">M</div>
          <div>
            <div className="font-semibold text-slate-800 text-sm leading-tight">Mirro Whiteboard</div>
            <div className="text-[11px] text-slate-400">Room: {roomId}</div>
          </div>
        </div>

        <div className="pointer-events-auto flex items-center gap-2 bg-white/95 backdrop-blur px-3 py-2 rounded-xl shadow-sm border border-slate-200">
          <div className="flex items-center gap-1.5 text-xs text-slate-600 px-2">
            <Users className="w-4 h-4 text-indigo-600" />
            <span>{cursors.length + 1} online</span>
          </div>
          <button
            onClick={copyShareLink}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg transition"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Share2 className="w-3.5 h-3.5" />}
            {copied ? 'Copied!' : 'Share'}
          </button>
          <button
            onClick={() => setAiOpen((v) => !v)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg shadow-sm transition"
          >
            <Sparkles className="w-3.5 h-3.5" />
            AI Facilitator
          </button>
        </div>
      </div>

      {/* Left Toolbar */}
      <div className="ui-panel fixed left-4 top-1/2 -translate-y-1/2 z-30 flex flex-col gap-1.5 bg-white/95 backdrop-blur p-2 rounded-2xl shadow-md border border-slate-200">
        {[
          { id: 'select', icon: MousePointer2, label: 'Select' },
          { id: 'pan', icon: Hand, label: 'Pan' },
          { id: 'sticky', icon: StickyNote, label: 'Sticky Note' },
          { id: 'rect', icon: Square, label: 'Shape' },
          { id: 'pen', icon: Pen, label: 'Draw' },
        ].map(({ id, icon: Icon, label }) => (
          <button
            key={id}
            title={label}
            onClick={() => setTool(id)}
            className={`p-2.5 rounded-xl transition ${
              tool === id ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Icon className="w-5 h-5" />
          </button>
        ))}
        {selectedId && (
          <button
            title="Delete Selected"
            onClick={deleteSelected}
            className="p-2.5 rounded-xl text-red-500 hover:bg-red-50 transition mt-1 border-t border-slate-100"
          >
            <Trash2 className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* Zoom Controls */}
      <div className="ui-panel fixed bottom-4 left-4 z-30 flex items-center gap-1 bg-white/95 backdrop-blur px-2 py-1.5 rounded-xl shadow-sm border border-slate-200 text-xs font-medium text-slate-600">
        <button onClick={() => setCamera((c) => ({ ...c, zoom: Math.max(0.3, c.zoom - 0.15) }))} className="p-1 hover:bg-slate-100 rounded">
          <Minus className="w-3.5 h-3.5" />
        </button>
        <span className="w-11 text-center">{Math.round(camera.zoom * 100)}%</span>
        <button onClick={() => setCamera((c) => ({ ...c, zoom: Math.min(3, c.zoom + 0.15) }))} className="p-1 hover:bg-slate-100 rounded">
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Infinite Canvas Layer */}
      <div
        className="absolute inset-0 origin-top-left"
        style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})` }}
      >
        <svg className="absolute inset-0 overflow-visible pointer-events-none">
          {[...strokes, ...(draftStroke ? [draftStroke] : [])].map((s) => (
            <path
              key={s.id}
              d={pointsToPath(s.points)}
              fill="none"
              stroke={s.color || '#1E293B'}
              strokeWidth={3}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          ))}
        </svg>

        {items.map((item) => (
          <div
            key={item.id}
            onPointerDown={(e) => {
              if (tool !== 'select') return;
              e.stopPropagation();
              setSelectedId(item.id);
              const pt = toCanvas(e.clientX, e.clientY);
              draggingItem.current = { id: item.id, offsetX: pt.x - item.x, offsetY: pt.y - item.y };
            }}
            style={{
              left: item.x,
              top: item.y,
              width: item.w,
              height: item.h,
              backgroundColor: item.color,
            }}
            className={`absolute p-3 flex flex-col transition-shadow ${
              item.type === 'sticky' ? 'rounded-md shadow-md' : 'rounded-xl border-2 border-indigo-400 shadow-sm'
            } ${selectedId === item.id ? 'ring-2 ring-indigo-600' : ''}`}
          >
            <textarea
              value={item.text}
              onChange={(e) => updateItem(item.id, { text: e.target.value })}
              onPointerDown={(e) => e.stopPropagation()}
              className="w-full h-full bg-transparent resize-none outline-none text-sm text-slate-800 font-medium leading-snug"
              placeholder="Write something..."
            />
          </div>
        ))}

        {cursors.map(({ clientId, cursor, user }) => (
          <div
            key={clientId}
            className="absolute pointer-events-none transition-transform duration-75"
            style={{ transform: `translate(${cursor.x}px, ${cursor.y}px)` }}
          >
            <div className="w-3 h-3 rounded-full border-2 border-white shadow" style={{ backgroundColor: user.color }} />
            <span
              className="ml-2 px-2 py-0.5 rounded text-[10px] font-semibold text-white whitespace-nowrap shadow-sm"
              style={{ backgroundColor: user.color }}
            >
              {user.name}
            </span>
          </div>
        ))}
      </div>

      {/* Gemini AI Facilitator Drawer */}
      {aiOpen && (
        <div className="ui-panel fixed top-20 right-4 bottom-4 w-80 z-40 bg-white rounded-2xl shadow-xl border border-slate-200 flex flex-col overflow-hidden">
          <div className="p-4 border-b border-slate-100 flex items-center justify-between bg-indigo-50/50">
            <div className="flex items-center gap-2 font-semibold text-slate-800 text-sm">
              <Sparkles className="w-4 h-4 text-indigo-600" />
              Gemini AI Facilitator
            </div>
            <button onClick={() => setAiOpen(false)} className="text-slate-400 hover:text-slate-600">
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-4 flex-1 overflow-y-auto space-y-3 text-sm">
            <input
              type="text"
              value={aiPrompt}
              onChange={(e) => setAiPrompt(e.target.value)}
              placeholder="Topic for brainstorming..."
              className="w-full px-3 py-2 border border-slate-200 rounded-lg text-xs outline-none focus:border-indigo-500"
            />

            <div className="grid grid-cols-3 gap-1.5">
              <button onClick={() => runAI('summarize')} className="py-2 px-2 bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-700 rounded-lg text-xs font-medium transition">
                Summarize
              </button>
              <button onClick={() => runAI('cluster')} className="py-2 px-2 bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-700 rounded-lg text-xs font-medium transition">
                Cluster
              </button>
              <button onClick={() => runAI('brainstorm')} className="py-2 px-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-medium transition">
                Brainstorm
              </button>
            </div>

            {aiLoading && (
              <div className="flex items-center justify-center gap-2 py-8 text-indigo-600 text-xs">
                <Loader2 className="w-4 h-4 animate-spin" />
                Gemini thinking...
              </div>
            )}

            {aiResult && !aiLoading && (
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 space-y-2 text-xs text-slate-700">
                {aiResult.error && <div className="text-red-500">{aiResult.error}</div>}

                {aiResult.summary && (
                  <>
                    <div className="font-semibold text-slate-900">Summary</div>
                    <p>{aiResult.summary}</p>
                    {aiResult.actions?.length > 0 && (
                      <ul className="list-disc pl-4 space-y-1">
                        {aiResult.actions.map((a, i) => <li key={i}>{a}</li>)}
                      </ul>
                    )}
                  </>
                )}

                {aiResult.clusters && aiResult.clusters.map((c, i) => (
                  <div key={i} className="p-2 bg-white rounded-lg border border-slate-100">
                    <div className="font-semibold text-indigo-700">{c.title}</div>
                    <ul className="list-disc pl-4 mt-1 space-y-0.5">
                      {c.items?.map((it, j) => <li key={j}>{it}</li>)}
                    </ul>
                  </div>
                ))}

                {aiResult.ideas && (
                  <div className="space-y-2">
                    <div className="font-semibold text-slate-900">Generated Ideas</div>
                    <ul className="list-disc pl-4 space-y-1">
                      {aiResult.ideas.map((idea, i) => <li key={i}>{idea}</li>)}
                    </ul>
                    <button
                      onClick={() => addIdeasToBoard(aiResult.ideas)}
                      className="w-full py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-medium transition"
                    >
                      + Add All to Board
                    </button>
                  </div>
                )}

                {aiResult.raw && <pre className="whitespace-pre-wrap">{aiResult.raw}</pre>}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}