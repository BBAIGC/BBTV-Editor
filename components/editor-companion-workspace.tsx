'use client';
import { useEffect, useRef, useState } from 'react';
import { CanvasVideoTools, type CanvasVideoTool } from './canvas-video-tools';
import type { CanvasVideoNodeData, CanvasNodeMedia, CanvasVideoEditProject } from '@/shared/lib/canvas/types';
import './editor-companion-workspace.css';

type Session = { sessionId: string; canvasId?: string; sourceData: CanvasVideoNodeData; project?: CanvasVideoEditProject; audioSources: { id: string; title: string; media: CanvasNodeMedia }[]; operation: string; resultSequence: number };
type EditorBridge = { getSession: () => Promise<{ sessionId: string; token: string }>; windowAction?: (action: 'close' | 'minimize') => void | Promise<unknown> };
export function EditorCompanionWorkspace({ sessionId }: { sessionId: string }) {
  const [session, setSession] = useState<Session | null>(null), [error, setError] = useState('');
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const access = useRef(''), sequence = useRef(0), pending = useRef(Promise.resolve()), closed = useRef(false);
  const unsynced = useRef<Record<string, unknown>>({});
  const update = (patch: Record<string, unknown>) => {
    const number = ++sequence.current;
    const task = pending.current.catch(() => {}).then(async () => {
      if (!access.current || closed.current && patch.status !== 'closed') return;
      const payload = { ...unsynced.current, ...patch };
      unsynced.current = patch.status === 'closed' ? { ...unsynced.current, ...(patch.project ? { project: patch.project } : {}) } : payload;
      let failure: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await fetch(`/api/editor-sessions/${sessionId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access.current}` }, body: JSON.stringify({ ...payload, sequence: number }), signal: AbortSignal.timeout(10000) });
          const result = await response.json();
          if (!response.ok) {
            setConnection(response.status >= 500 ? 'disconnected' : 'connected');
            if (response.status < 500) unsynced.current = {};
            throw Object.assign(new Error(result.error || '无法同步剪辑会话'), { retryable: response.status >= 500 });
          }
          unsynced.current = {}; setConnection('connected'); setError(''); return;
        } catch (caught) {
          failure = caught;
          if ((caught as { retryable?: boolean })?.retryable === false) throw caught;
          setConnection('disconnected');
        }
      }
      throw failure;
    });
    pending.current = task.catch(failure => { setError(failure instanceof Error ? failure.message : '同步失败'); });
    return task;
  };
  useEffect(() => {
    let alive = true;
    void (async () => {
      const bridge = (window as Window & { bbtvEditor?: EditorBridge }).bbtvEditor;
      if (!bridge?.getSession) throw new Error('请从 BBTV 画布打开此剪辑会话。');
      const identity = await bridge.getSession(); if (identity.sessionId !== sessionId || !/^[a-f0-9]{64}$/.test(identity.token)) throw new Error('剪辑会话无效。');
      access.current = identity.token;
      const response = await fetch(`/api/editor-sessions/${sessionId}`, { headers: { Authorization: `Bearer ${identity.token}` }, cache: 'no-store', signal: AbortSignal.timeout(15000) }), body = await response.json();
      if (!response.ok) throw new Error(body.error || '剪辑会话已失效。');
      sequence.current = Number(body.updateSequence) || 0;
      if (alive) { setSession(body); await update({ ready: true }); }
    })().catch(failure => { if (alive) setError(failure instanceof Error ? failure.message : '无法打开剪辑'); });
    return () => { alive = false; };
  }, [sessionId]);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null), lastDraft = useRef<CanvasVideoEditProject | null>(null);
  const saveDraft = (project: CanvasVideoEditProject) => {
    const previous = lastDraft.current;
    if (previous?.sourceVideo.url === project.sourceVideo.url && JSON.stringify(previous.document) === JSON.stringify(project.document)) project = { ...project, cleanVideo: previous.cleanVideo, renderedVideo: previous.renderedVideo };
    lastDraft.current = project; if (draftTimer.current) clearTimeout(draftTimer.current); draftTimer.current = setTimeout(() => { void update({ project }).catch(() => {}); }, 450);
  };
  const latestUpdate = useRef(update); latestUpdate.current = update;
  useEffect(() => { if (!session) return; const timer = setInterval(() => { if (!closed.current) void latestUpdate.current({}).catch(() => {}); }, 5000); return () => clearInterval(timer); }, [session]);
  useEffect(() => {
    const beforeClose = (event: Event) => {
      if (event.defaultPrevented || closed.current) return;
      const detail = (event as CustomEvent).detail;
      const saving = (async () => { if (draftTimer.current) clearTimeout(draftTimer.current); await latestUpdate.current({ status: 'closed', stage: '已关闭剪辑', ...(lastDraft.current ? { project: lastDraft.current } : {}) }); closed.current = true; })();
      detail?.waitUntil?.(saving);
    };
    window.addEventListener('bbtv:before-editor-close', beforeClose); return () => { window.removeEventListener('bbtv:before-editor-close', beforeClose); if (draftTimer.current) clearTimeout(draftTimer.current); };
  }, []);
  if (!session) return <main className="bbtv-companion-loading"><strong>BBTV 剪辑</strong><p role="status">{error || '正在打开剪辑工程…'}</p></main>;
  const standalone = session.canvasId?.startsWith('standalone_');
  const source = session.project || session.sourceData.videoEditProject;
  const media = source?.sourceVideo || session.sourceData.subtitles?.sourceVideo || session.sourceData.video!;
  return <div className="bbtv-companion-workspace">
    {error && <div className="bbtv-companion-sync-error" role="alert">{error}<button onClick={() => setError('')}>关闭</button></div>}
    <CanvasVideoTools media={media} project={source} subtitles={session.sourceData.subtitles} title={session.sourceData.title} external canvasConnection={{ state: connection, label: standalone ? connection === 'connected' ? '本地剪辑' : '正在连接剪辑服务' : connection === 'connected' ? 'BBTV画布 · 已连接' : connection === 'connecting' ? 'BBTV画布 · 正在连接' : 'BBTV画布 · 正在重连', onClick: () => { void update({}).catch(() => {}); } }} operation={session.operation as CanvasVideoTool} audioSources={session.audioSources} onDraft={saveDraft} onClose={() => { void update({ status: 'closed', stage: '已关闭剪辑', ...(lastDraft.current ? { project: lastDraft.current } : {}) }).then(() => { closed.current = true; void (window as Window & { bbtvEditor?: EditorBridge }).bbtvEditor?.windowAction?.('close'); }).catch(() => {}); }} onStart={() => { void update({ status: 'running', stage: '准备处理', progress: 0 }).catch(() => {}); }} onProgress={(stage, progress) => { void update({ status: /等待保存/.test(stage) ? 'editing' : 'running', stage, progress }).catch(() => {}); }} onFailure={(message, canceled) => { void update({ status: canceled ? 'editing' : 'error', stage: canceled ? '已停止处理' : '剪辑处理失败', error: canceled ? undefined : message, progress: null }).catch(() => {}); }} onComplete={async outputs => {
      const project = outputs.find(output => output.project)?.project;
      if (draftTimer.current) clearTimeout(draftTimer.current);
      if (project) lastDraft.current = project;
      await update({ status: 'success', stage: '剪辑完成', progress: 100, outputs: outputs.map(({ media, kind, label }) => ({ media, kind, label })), project });
    }} />
  </div>;
}
