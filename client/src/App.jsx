import React, { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { IndexeddbPersistence } from 'y-indexeddb';
import { toPng } from 'html-to-image';
import {
  MousePointer2, Hand, StickyNote, Pen, Square,
  Sparkles, Trash2, Plus, Minus, Users, Share2, X, Loader2, Check,
  Sun, Moon, Undo2, Redo2, Download
} from 'lucide-react';

const STICKY_THEMES = [
  { name: 'Amber', bg: '#FEF08A', border: '#FACC15', text: '#422006' },
  { name: 'Rose', bg: '#FECDD3', border: '#FB7185', text: '#4C0519' },
  { name: 'Sky', bg: '#BAE6FD', border: '#38BDF8', text: '#082F49' },
  { name: 'Mint', bg: '#BBF7D0', border: '#4ADE80', text: '#052E16' },
  { name: 'Lavender', bg: '#DDD6FE', border: '#A78BFA', text: '#2E1065' },
  { name: 'Peach', bg: '#FED7AA', border: '#FB923C', text: '#431407' },
];

const PEN_COLORS = ['#F8FAFC', '#818CF8', '#F472B6', '#34D399', '#FBBF24', '#1E293B'];
const CURSOR_COLORS = ['#F43F5E', '#6366F1', '#10B981', '#A855F7', '#F59E0B', '#06B6D4'];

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
  const [darkMode, setDarkMode] = useState(true);

  const [tool, setTool] = useState('select');
  const [penColor, setPenColor] = useState('#818CF8');
  const [items, setItems] = useState([]);
  const [strokes, setStrokes] = useState([]);
  const [cursors, setCursors] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);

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

  const boardRef = useRef(null);
  const yItemsRef = useRef(null);
  const yStrokesRef = useRef(null);
  const undoManagerRef = useRef(null);
  const providerRef = useRef(null);

  useEffect(() => {
    const ydoc = new Y.Doc();
    const idb = new IndexeddbPersistence(`mirro-${roomId}`, ydoc);
    const provider = new WebsocketProvider((import.meta.env.VITE_WS_URL || 'ws://localhost:4000'), roomId, ydoc);
    providerRef.current = provider;

    const yItems = ydoc.getMap('items');
    const yStrokes = ydoc.getArray('strokes');
    yItemsRef.current = yItems;
    yStrokesRef.current = yStrokes;
    undoManagerRef.current = new Y.UndoManager([yItems, yStrokes]);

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

    const onKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        if (document.activeElement?.tagName === 'TEXTAREA' || document.activeElement?.tagName === 'INPUT') return;
        e.preventDefault();
        if (e.shiftKey) undoManagerRef.current?.redo();
        else undoManagerRef.current?.undo();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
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
    const theme = STICKY_THEMES[Math.floor(Math.random() * STICKY_THEMES.length)];
    const item = {
      id,
      type,
      x,
      y,
      w: type === 'sticky' ? 215 : 190,
      h: type === 'sticky' ? 170 : 125,
      color: type === 'sticky' ? theme.bg : '#312E81',
      border: type === 'sticky' ? theme.border : '#818CF8',
      textColor: type === 'sticky' ? theme.text : '#EEF2FF',
      text: text || (type === 'sticky' ? 'Type your idea...' : 'Concept Box'),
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

  const handleExportPng = async () => {
    if (!boardRef.current) return;
    setExporting(true);
    try {
      const dataUrl = await toPng(boardRef.current, {
        cacheBust: true,
        backgroundColor: darkMode ? '#0B0F19' : '#F8FAFC',
        filter: (node) => !node.classList?.contains('ui-panel'),
      });
      const link = document.createElement('a');
      link.download = `mirro-${roomId}.png`;
      link.href = dataUrl;
      link.click();
    } catch (err) {
      console.error('Export failed:', err);
    } finally {
      setExporting(false);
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
      addItem('sticky', pt.x - 107, pt.y - 85);
      return;
    }

    if (tool === 'rect') {
      addItem('rect', pt.x - 95, pt.y - 62);
      return;
    }

    if (tool === 'pen') {
      currentStroke.current = { id: crypto.randomUUID(), color: penColor, points: [pt] };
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
      const res = await fetch(`${import.meta.env.VITE_API_URL || 'http://localhost:4000'}/api/boards/${roomId}/ai`, {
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
      addItem('sticky', 140 + (idx % 3) * 245, 130 + Math.floor(idx / 3) * 200, idea);
    });
  };

  const copyShareLink = () => {
    navigator.clipboard.writeText(window.location.href);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const pointsToPath = (pts) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');

  const selectedItem = items.find((i) => i.id === selectedId);
  const panelClass = darkMode
    ? 'bg-slate-900/80 border-white/10 text-slate-100 shadow-2xl shadow-black/40'
    : 'bg-white/85 border-slate-200/80 text-slate-800 shadow-xl shadow-slate-200/60';

  return (
    <div
      ref={boardRef}
      className={`relative w-screen h-screen overflow-hidden select-none transition-colors duration-300 ${
        darkMode ? 'bg-[#0B0F19]' : 'bg-[#F8FAFC]'
      }`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onWheel={handleWheel}
      style={{
        cursor: tool === 'pan' ? 'grab' : tool === 'pen' ? 'crosshair' : 'default',
        backgroundImage: darkMode
          ? 'radial-gradient(rgba(148, 163, 184, 0.18) 1px, transparent 1px)'
          : 'radial-gradient(#CBD5E1 1px, transparent 1px)',
        backgroundSize: `${26 * camera.zoom}px ${26 * camera.zoom}px`,
        backgroundPosition: `${camera.x}px ${camera.y}px`,
      }}
    >
      {/* Ambient Background Glow (Dark Mode) */}
      {darkMode && (
        <div className="pointer-events-none fixed inset-0 overflow-hidden">
          <div className="absolute -top-40 -left-40 w-96 h-96 bg-indigo-600/15 rounded-full blur-3xl" />
          <div className="absolute -bottom-40 -right-40 w-96 h-96 bg-purple-600/15 rounded-full blur-3xl" />
        </div>
      )}

      {/* Top Floating Bar */}
      <div className="ui-panel fixed top-4 left-4 right-4 z-30 flex items-center justify-between pointer-events-none">
        <div className={`pointer-events-auto flex items-center gap-3 backdrop-blur-xl px-4 py-2 rounded-2xl border ${panelClass}`}>
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-500 via-purple-500 to-pink-500 text-white font-bold flex items-center justify-center text-sm shadow-lg shadow-indigo-500/30">
            M
          </div>
          <div>
            <div className="font-semibold text-sm tracking-tight leading-tight">Mirro Studio</div>
            <div className={`text-[11px] ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>
              Room • {roomId}
            </div>
          </div>
        </div>

        <div className={`pointer-events-auto flex items-center gap-2 backdrop-blur-xl px-3 py-2 rounded-2xl border ${panelClass}`}>
          <div className="flex items-center gap-1.5 text-xs px-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <Users className="w-3.5 h-3.5 text-indigo-400" />
            <span className="font-medium">{cursors.length + 1}</span>
          </div>

          <button
            onClick={() => undoManagerRef.current?.undo()}
            title="Undo (Cmd+Z)"
            className={`p-2 rounded-xl transition ${darkMode ? 'hover:bg-white/10 text-slate-300' : 'hover:bg-slate-100 text-slate-600'}`}
          >
            <Undo2 className="w-4 h-4" />
          </button>

          <button
            onClick={() => undoManagerRef.current?.redo()}
            title="Redo (Cmd+Shift+Z)"
            className={`p-2 rounded-xl transition ${darkMode ? 'hover:bg-white/10 text-slate-300' : 'hover:bg-slate-100 text-slate-600'}`}
          >
            <Redo2 className="w-4 h-4" />
          </button>

          <button
            onClick={handleExportPng}
            disabled={exporting}
            title="Export as PNG"
            className={`p-2 rounded-xl transition ${darkMode ? 'hover:bg-white/10 text-slate-300' : 'hover:bg-slate-100 text-slate-600'}`}
          >
            {exporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
          </button>

          <button
            onClick={() => setDarkMode((d) => !d)}
            title="Toggle Theme"
            className={`p-2 rounded-xl transition ${
              darkMode ? 'hover:bg-white/10 text-amber-300' : 'hover:bg-slate-100 text-slate-600'
            }`}
          >
            {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>

          <button
            onClick={copyShareLink}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl transition ${
              darkMode ? 'bg-white/10 hover:bg-white/15 text-slate-100' : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
            }`}
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Share2 className="w-3.5 h-3.5" />}
            {copied ? 'Copied' : 'Share'}
          </button>

          <button
            onClick={() => setAiOpen((v) => !v)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold bg-gradient-to-r from-indigo-500 via-purple-500 to-pink-500 hover:opacity-95 text-white rounded-xl shadow-lg shadow-indigo-500/25 transition"
          >
            <Sparkles className="w-3.5 h-3.5" />
            AI Facilitator
          </button>
        </div>
      </div>

      {/* Left Floating Toolbar */}
      <div className={`ui-panel fixed left-4 top-1/2 -translate-y-1/2 z-30 flex flex-col gap-1.5 backdrop-blur-xl p-2 rounded-2xl border ${panelClass}`}>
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
            className={`p-2.5 rounded-xl transition-all ${
              tool === id
                ? 'bg-gradient-to-br from-indigo-500 to-purple-600 text-white shadow-lg shadow-indigo-500/30 scale-105'
                : darkMode
                ? 'text-slate-400 hover:text-white hover:bg-white/10'
                : 'text-slate-600 hover:bg-slate-100'
            }`}
          >
            <Icon className="w-5 h-5" />
          </button>
        ))}

        {selectedId && (
          <button
            title="Delete Selected"
            onClick={deleteSelected}
            className="p-2.5 rounded-xl text-rose-400 hover:bg-rose-500/15 transition mt-1 border-t border-white/10"
          >
            <Trash2 className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* Context Color Bar */}
      {(tool === 'pen' || (selectedItem && selectedItem.type === 'sticky')) && (
        <div className={`ui-panel fixed bottom-5 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 backdrop-blur-xl px-3.5 py-2 rounded-full border ${panelClass}`}>
          {tool === 'pen' ? (
            <>
              <span className="text-[11px] font-medium opacity-70 mr-1">Ink</span>
              {PEN_COLORS.map((c) => (
                <button
                  key={c}
                  onClick={() => setPenColor(c)}
                  className={`w-5 h-5 rounded-full border-2 transition ${
                    penColor === c ? 'scale-125 border-indigo-400' : 'border-white/20'
                  }`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </>
          ) : (
            <>
              <span className="text-[11px] font-medium opacity-70 mr-1">Note Color</span>
              {STICKY_THEMES.map((t) => (
                <button
                  key={t.name}
                  onClick={() => updateItem(selectedId, { color: t.bg, border: t.border, textColor: t.text })}
                  className={`w-5 h-5 rounded-full border-2 transition ${
                    selectedItem.color === t.bg ? 'scale-125 border-indigo-400' : 'border-white/20'
                  }`}
                  style={{ backgroundColor: t.bg }}
                />
              ))}
            </>
          )}
        </div>
      )}

      {/* Zoom Controls */}
      <div className={`ui-panel fixed bottom-4 left-4 z-30 flex items-center gap-1 backdrop-blur-xl px-2.5 py-1.5 rounded-xl border text-xs font-medium ${panelClass}`}>
        <button onClick={() => setCamera((c) => ({ ...c, zoom: Math.max(0.3, c.zoom - 0.15) }))} className="p-1 hover:bg-white/10 rounded-lg">
          <Minus className="w-3.5 h-3.5" />
        </button>
        <span className="w-11 text-center">{Math.round(camera.zoom * 100)}%</span>
        <button onClick={() => setCamera((c) => ({ ...c, zoom: Math.min(3, c.zoom + 0.15) }))} className="p-1 hover:bg-white/10 rounded-lg">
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
              stroke={s.color || '#818CF8'}
              strokeWidth={3.5}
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
              borderColor: item.border || 'transparent',
            }}
            className={`absolute p-3.5 flex flex-col transition-shadow ${
              item.type === 'sticky'
                ? 'rounded-xl border-t-4 shadow-xl shadow-black/25'
                : 'rounded-2xl border-2 shadow-lg shadow-indigo-500/20'
            } ${selectedId === item.id ? 'ring-2 ring-indigo-400 ring-offset-2 ring-offset-transparent' : ''}`}
          >
            <textarea
              value={item.text}
              onChange={(e) => updateItem(item.id, { text: e.target.value })}
              onPointerDown={(e) => e.stopPropagation()}
              style={{ color: item.textColor || '#1E293B' }}
              className="w-full h-full bg-transparent resize-none outline-none text-sm font-medium leading-relaxed"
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
            <div className="w-3.5 h-3.5 rounded-full border-2 border-white shadow-lg" style={{ backgroundColor: user.color }} />
            <span
              className="ml-2 px-2.5 py-0.5 rounded-full text-[10px] font-semibold text-white whitespace-nowrap shadow-md"
              style={{ backgroundColor: user.color }}
            >
              {user.name}
            </span>
          </div>
        ))}
      </div>

      {/* Gemini AI Facilitator Drawer */}
      {aiOpen && (
        <div className={`ui-panel fixed top-20 right-4 bottom-4 w-80 z-40 backdrop-blur-2xl rounded-2xl border flex flex-col overflow-hidden ${panelClass}`}>
          <div className={`p-4 border-b flex items-center justify-between ${darkMode ? 'border-white/10 bg-white/5' : 'border-slate-100 bg-indigo-50/50'}`}>
            <div className="flex items-center gap-2 font-semibold text-sm">
              <Sparkles className="w-4 h-4 text-purple-400" />
              Gemini AI Facilitator
            </div>
            <button onClick={() => setAiOpen(false)} className="opacity-60 hover:opacity-100">
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-4 flex-1 overflow-y-auto space-y-3 text-sm">
            <input
              type="text"
              value={aiPrompt}
              onChange={(e) => setAiPrompt(e.target.value)}
              placeholder="Topic for brainstorming..."
              className={`w-full px-3.5 py-2.5 rounded-xl text-xs outline-none border transition ${
                darkMode
                  ? 'bg-slate-800/80 border-white/10 text-white placeholder-slate-400 focus:border-indigo-400'
                  : 'bg-white border-slate-200 text-slate-800 focus:border-indigo-500'
              }`}
            />

            <div className="grid grid-cols-3 gap-1.5">
              <button
                onClick={() => runAI('summarize')}
                className={`py-2 px-2 rounded-xl text-xs font-medium transition ${
                  darkMode ? 'bg-white/10 hover:bg-white/15 text-slate-200' : 'bg-slate-100 hover:bg-indigo-50 text-slate-700'
                }`}
              >
                Summarize
              </button>
              <button
                onClick={() => runAI('cluster')}
                className={`py-2 px-2 rounded-xl text-xs font-medium transition ${
                  darkMode ? 'bg-white/10 hover:bg-white/15 text-slate-200' : 'bg-slate-100 hover:bg-indigo-50 text-slate-700'
                }`}
              >
                Cluster
              </button>
              <button
                onClick={() => runAI('brainstorm')}
                className="py-2 px-2 bg-gradient-to-r from-indigo-500 to-purple-600 hover:opacity-95 text-white rounded-xl text-xs font-semibold shadow-md shadow-indigo-500/20 transition"
              >
                Brainstorm
              </button>
            </div>

            {aiLoading && (
              <div className="flex items-center justify-center gap-2 py-8 text-indigo-400 text-xs">
                <Loader2 className="w-4 h-4 animate-spin" />
                Gemini thinking...
              </div>
            )}

            {aiResult && !aiLoading && (
              <div className={`p-3.5 rounded-xl border space-y-2.5 text-xs ${
                darkMode ? 'bg-slate-800/60 border-white/10 text-slate-200' : 'bg-slate-50 border-slate-200 text-slate-700'
              }`}>
                {aiResult.error && <div className="text-rose-400">{aiResult.error}</div>}

                {aiResult.summary && (
                  <>
                    <div className="font-semibold text-indigo-400">Summary</div>
                    <p className="leading-relaxed">{aiResult.summary}</p>
                    {aiResult.actions?.length > 0 && (
                      <ul className="list-disc pl-4 space-y-1">
                        {aiResult.actions.map((a, i) => <li key={i}>{a}</li>)}
                      </ul>
                    )}
                  </>
                )}

                {aiResult.clusters && aiResult.clusters.map((c, i) => (
                  <div key={i} className={`p-2.5 rounded-lg border ${darkMode ? 'bg-slate-900/60 border-white/10' : 'bg-white border-slate-100'}`}>
                    <div className="font-semibold text-purple-400">{c.title}</div>
                    <ul className="list-disc pl-4 mt-1 space-y-0.5">
                      {c.items?.map((it, j) => <li key={j}>{it}</li>)}
                    </ul>
                  </div>
                ))}

                {aiResult.ideas && (
                  <div className="space-y-2.5">
                    <div className="font-semibold text-indigo-400">Generated Ideas</div>
                    <ul className="list-disc pl-4 space-y-1.5 leading-relaxed">
                      {aiResult.ideas.map((idea, i) => <li key={i}>{idea}</li>)}
                    </ul>
                    <button
                      onClick={() => addIdeasToBoard(aiResult.ideas)}
                      className="w-full py-2 bg-gradient-to-r from-emerald-500 to-teal-500 hover:opacity-95 text-white rounded-xl font-semibold shadow-md shadow-emerald-500/20 transition"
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