import { readCanvasEditorHost, requestCanvasEditorHost, standaloneEditorHost } from '@/lib/editor-host-link';
import { listLocalCanvasDocuments } from '@/shared/models/local-canvas-store';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET() {
  if (!standaloneEditorHost()) return Response.json({ connected: true, canvases: await listLocalCanvasDocuments() }, { headers: { 'Cache-Control': 'no-store' } });
  if (!await readCanvasEditorHost()) return Response.json({ connected: false, canvases: [] });
  try { const response = await requestCanvasEditorHost('/api/editor-host/canvases'); return Response.json({ connected: true, ...await response.json() }, { headers: { 'Cache-Control': 'no-store' } }); }
  catch { return Response.json({ connected: false, canvases: [] }); }
}
