'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Download, FolderOpen, LoaderCircle, Plus, Upload, X } from 'lucide-react';
import { CanvasVideoTools, type CanvasVideoOutput } from './canvas-video-tools';
import { CanvasInlineSelect } from './canvas-inline-select';
import type { CanvasNodeMedia, CanvasVideoEditProject } from '@/shared/lib/canvas/types';
import { createVideoEditProject } from '@/shared/lib/canvas/video-editing';
import './editor-standalone-workspace.css';

type ProjectRecord = { id: string; title: string; project: CanvasVideoEditProject; resultMedia?: CanvasNodeMedia; createdAt: string; updatedAt: string };
type ProjectSummary = Pick<ProjectRecord, 'id' | 'title' | 'updatedAt'>;
type Host = { connected: boolean; canvases: { id: string; title?: string; name?: string }[] };
const decisions = (project: CanvasVideoEditProject) => JSON.stringify([project.sourceVideo.url, project.document, project.subtitles?.segments, project.subtitles?.style]);

export function EditorStandaloneWorkspace() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]), [opened, setOpened] = useState<ProjectRecord | null>(null), [editing, setEditing] = useState(false);
  const [host, setHost] = useState<Host>({ connected: false, canvases: [] }), [connecting, setConnecting] = useState(true), [canvasId, setCanvasId] = useState(''), [panel, setPanel] = useState(false);
  const [busy, setBusy] = useState(false), [processing, setProcessing] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [dirty, setDirty] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null), projectInput = useRef<HTMLInputElement>(null);
  const current = useRef<ProjectRecord | null>(null), draft = useRef<CanvasVideoEditProject | null>(null), timer = useRef<ReturnType<typeof setTimeout> | null>(null), saves = useRef(Promise.resolve<ProjectRecord | undefined>(undefined));
  const alive = useRef(true), revision = useRef(0);
  const reloadProjects = useCallback(async () => { const response = await fetch('/api/editor-projects', { cache: 'no-store' }); const body = await response.json(); if (response.ok && alive.current) setProjects(body.projects || []); }, []);
  const refreshHost = useCallback(async () => {
    try { const response = await fetch('/api/editor-host/status', { cache: 'no-store' }), value = await response.json(); if (!response.ok) throw new Error(); if (alive.current) { const next = { connected: value.connected === true, canvases: Array.isArray(value.canvases) ? value.canvases : [] }; setHost(next); setCanvasId(selected => next.canvases.some((canvas: { id: string }) => canvas.id === selected) ? selected : next.canvases[0]?.id || ''); } }
    catch { if (alive.current) setHost({ connected: false, canvases: [] }); }
    finally { if (alive.current) setConnecting(false); }
  }, []);
  useEffect(() => { alive.current = true; void reloadProjects(); void refreshHost(); const poll = setInterval(() => void refreshHost(), 5000); return () => { alive.current = false; clearInterval(poll); if (timer.current) clearTimeout(timer.current); }; }, [reloadProjects, refreshHost]);
  useEffect(() => { if (!panel) return; document.body.dataset.bbtvStandalonePanel = 'true'; return () => { delete document.body.dataset.bbtvStandalonePanel; }; }, [panel]);
  const persist = useCallback((project: CanvasVideoEditProject, resultMedia?: CanvasNodeMedia | null) => {
    const base = current.current; if (!base) return Promise.reject(new Error('请先导入或打开工程。'));
    const id = base.id, title = base.title, writeRevision = revision.current;
    const task = saves.current.catch(() => undefined).then(async () => {
      const response = await fetch(`/api/editor-projects/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, project, resultMedia: resultMedia === undefined ? current.current?.resultMedia || null : resultMedia }) }), body = await response.json();
      if (!response.ok) throw new Error(body.error || '工程保存失败。');
      if (alive.current && revision.current === writeRevision && current.current?.id === id) { current.current = body; setOpened(body); }
      return body as ProjectRecord;
    }); saves.current = task; return task;
  }, []);
  useEffect(() => {
    const beforeClose = (event: Event) => {
      if (event.defaultPrevented || !current.current || !draft.current) return;
      if (timer.current) clearTimeout(timer.current);
      (event as CustomEvent<{ waitUntil?: (saving: Promise<unknown>) => void }>).detail?.waitUntil?.(persist(draft.current));
    };
    window.addEventListener('bbtv:before-editor-close', beforeClose);
    return () => window.removeEventListener('bbtv:before-editor-close', beforeClose);
  }, [persist]);
  const openProject = async (id: string) => {
    setBusy(true); setError('');
    try { if (timer.current) clearTimeout(timer.current); if (current.current && draft.current) await persist(draft.current); const response = await fetch(`/api/editor-projects/${id}`, { cache: 'no-store' }), body = await response.json(); if (!response.ok) throw new Error(body.error || '无法打开工程。'); revision.current++; current.current = body; draft.current = body.project; setOpened(body); setDirty(false); setPanel(false); setEditing(true); setNotice(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '无法打开工程。'); }
    finally { setBusy(false); }
  };
  const createProject = async (title: string, project: CanvasVideoEditProject) => {
    const response = await fetch('/api/editor-projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, project }) }), body = await response.json(); if (!response.ok) throw new Error(body.error || '无法创建剪辑工程。');
    revision.current++; current.current = body; draft.current = body.project; setOpened(body); setDirty(false); setPanel(false); setEditing(true); void reloadProjects();
  };
  const importVideo = async (file?: File) => {
    if (!file || busy || processing) return; setBusy(true); setError('');
    try {
      if (!/\.(mp4|mov|webm)$/i.test(file.name)) throw new Error('请选择 MP4、MOV 或 WebM 视频。');
      if (timer.current) clearTimeout(timer.current); if (current.current && draft.current) await persist(draft.current);
      const form = new FormData(); form.append('file', file); const response = await fetch('/api/local-media', { method: 'POST', body: form }), body = await response.json();
      if (!response.ok || !body.data?.media?.url) throw new Error(body.message || '视频导入失败。');
      const metadata = await fetch('/api/video/metadata', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: body.data.media.url, summary: true }) }); const info = await metadata.json(); if (!metadata.ok || !Number.isFinite(info.duration) || info.duration <= 0) throw new Error(info.error || '无法读取视频时长。');
      const source = { ...body.data.media, durationSec: info.duration, width: info.width, height: info.height } as CanvasNodeMedia;
      await createProject(file.name.replace(/\.[^.]+$/, ''), createVideoEditProject(source, { clips: [{ id: crypto.randomUUID(), start: 0, end: info.duration, speed: 1, volume: 1, muted: false }], audio: { url: '', offset: 0, volume: 1, muted: false } }));
    } catch (cause) { setError(cause instanceof Error ? cause.message : '视频导入失败。'); }
    finally { setBusy(false); if (fileInput.current) fileInput.current.value = ''; }
  };
  const changeDraft = (project: CanvasVideoEditProject) => {
    const base = current.current; if (!base) return;
    const changed = decisions(project) !== decisions(base.project); draft.current = project;
    if (changed) { setDirty(true); current.current = { ...base, resultMedia: undefined }; }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { void persist(project, changed ? null : undefined).catch(cause => { if (alive.current) setError(cause.message); }); }, 500);
  };
  const complete = async (outputs: CanvasVideoOutput[]) => {
    const video = outputs.find(output => output.kind === 'video'); if (!video?.project) { setProcessing(false); setNotice('音频已处理，可从编辑器导出。'); return; }
    if (timer.current) clearTimeout(timer.current); draft.current = video.project;
    await persist(video.project, video.media); setProcessing(false); setDirty(false); setNotice('已保存到本机工程'); void reloadProjects();
  };
  const closeEditor = async () => { if (timer.current) clearTimeout(timer.current); try { if (draft.current) await persist(draft.current); setEditing(false); setPanel(false); void reloadProjects(); } catch (cause) { setError(cause instanceof Error ? cause.message : '无法保存工程。'); } };
  const exportProject = async () => { if (!current.current || !draft.current) return; const saved = await persist(draft.current); const url = URL.createObjectURL(new Blob([JSON.stringify(saved, null, 2)], { type: 'application/json' })); const link = document.createElement('a'); link.href = url; link.download = `${saved.title}.bbtv-edit.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); setNotice('工程文件已导出'); };
  const importProjectFile = async (file?: File) => { if (!file) return; setBusy(true); setError(''); try { if (timer.current) clearTimeout(timer.current); if (current.current && draft.current) await persist(draft.current); const value = JSON.parse(await file.text()); await createProject(value.title || file.name, value.project); } catch (cause) { setError(cause instanceof Error ? cause.message : '工程文件无效。'); } finally { setBusy(false); if (projectInput.current) projectInput.current.value = ''; } };
  const publish = async () => {
    if (!current.current?.resultMedia || dirty || !host.connected || !canvasId || busy) return; setBusy(true); setError('');
    try { if (draft.current) await persist(draft.current); const id = current.current.id; const response = await fetch(`/api/editor-projects/${id}/publish`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ canvasId }) }), body = await response.json(); if (!response.ok) throw new Error(body.error || '同步到画布失败。'); window.dispatchEvent(new CustomEvent('bbtv:editor-standalone-result', { detail: { projectId: id, canvasId, result: body } })); setNotice('已同步到画布'); setPanel(false); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '同步到画布失败。'); }
    finally { setBusy(false); }
  };
  const connectionState = connecting ? 'connecting' : host.connected ? 'connected' : 'disconnected';
  return <div className="bbtv-standalone-workspace">
    <input ref={fileInput} hidden type="file" accept="video/mp4,video/webm,video/quicktime,.mp4,.mov,.webm" aria-label="导入剪辑视频" onChange={event => void importVideo(event.target.files?.[0])}/><input ref={projectInput} hidden type="file" accept=".json,.bbtv-edit.json" aria-label="打开剪辑工程文件" onChange={event => void importProjectFile(event.target.files?.[0])}/>
    {!editing && <main className="bbtv-standalone-home"><header><strong>BBTV 剪辑</strong><button className={`bbtv-standalone-connection is-${connectionState}`} onClick={() => { setPanel(true); void refreshHost(); }}><i/>BBTV画布 · {connecting ? '连接中' : host.connected ? '已连接' : '未连接'}</button></header><section className="bbtv-standalone-start"><h1>开始剪辑</h1><p>导入视频，或继续本机保存的工程。</p><div><button disabled={busy} onClick={() => fileInput.current?.click()}>{busy ? <LoaderCircle className="bbtv-spin" size={20}/> : <Upload size={20}/>}导入视频</button><button disabled={busy} onClick={() => projectInput.current?.click()}><FolderOpen size={20}/>打开工程文件</button></div></section><section className="bbtv-standalone-projects"><h2>最近工程</h2>{projects.length ? projects.map(project => <button key={project.id} disabled={busy} onClick={() => void openProject(project.id)}><span>{project.title}</span><time>{new Date(project.updatedAt).toLocaleString('zh-CN')}</time><ArrowLeft size={15}/></button>) : <p>工程会保存在这台电脑。</p>}</section></main>}
    {editing && opened && <CanvasVideoTools key={opened.id} external title={opened.title} media={opened.project.sourceVideo} project={opened.project} canvasConnection={{ state: connectionState, label: host.connected ? 'BBTV画布 · 已连接' : connecting ? 'BBTV画布 · 连接中' : 'BBTV画布 · 未连接', onClick: () => { setPanel(true); void refreshHost(); } }} onDraft={changeDraft} onStart={() => setProcessing(true)} onProgress={stage => { if (/等待保存/.test(stage)) setProcessing(false); }} onFailure={message => { setProcessing(false); setError(message); }} onClose={() => void closeEditor()} onComplete={complete}/>}
    {(error || notice) && createPortal(<div className={`bbtv-standalone-notice${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>{error || notice}<button aria-label="关闭剪辑提示" onClick={() => { setError(''); setNotice(''); }}><X size={14}/></button></div>, document.body)}
    {panel && createPortal(<div className="bbtv-standalone-panel-backdrop" onPointerDown={event => { if (event.target === event.currentTarget) setPanel(false); }}><section className="bbtv-standalone-panel" role="dialog" aria-modal="true" aria-label="画布连接与工程"><header><strong>画布连接与工程</strong><button aria-label="关闭工程面板" onClick={() => setPanel(false)}><X size={16}/></button></header><p className={`bbtv-standalone-connection is-${connectionState}`}><i/>{connecting ? '正在连接 BBTV画布' : host.connected ? '已连接 BBTV画布' : 'BBTV画布未连接'}</p>{host.connected ? <><label>目标画布<CanvasInlineSelect label="同步目标画布" value={canvasId || '__none'} onValueChange={setCanvasId} options={host.canvases.length ? host.canvases.map(canvas => ({ value: canvas.id, label: canvas.title || canvas.name || '未命名画布' })) : [{ value: '__none', label: '没有打开的画布', disabled: true }]}/></label><button className="is-primary" disabled={busy || dirty || !current.current?.resultMedia || !canvasId} onClick={() => void publish()}>同步到画布</button>{dirty && <small>修改后请先在剪辑中保存结果。</small>}</> : <p>可以独立导入、剪辑和导出；打开 BBTV 后可同步结果。</p>}<div className="bbtv-standalone-project-actions"><button disabled={busy || processing} onClick={() => fileInput.current?.click()}><Plus size={14}/>导入新视频</button><button disabled={busy || processing} onClick={() => projectInput.current?.click()}><FolderOpen size={14}/>打开工程文件</button>{opened && <><button disabled={busy} onClick={() => void exportProject()}><Download size={14}/>导出工程文件</button><button disabled={busy || processing} onClick={() => void closeEditor()}><ArrowLeft size={14}/>返回工程列表</button></>}</div></section></div>, document.body)}
  </div>;
}
