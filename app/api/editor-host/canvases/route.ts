import { authorizeEditorHostRequest } from '@/lib/editor-host-link';
import { listLocalCanvasDocuments } from '@/shared/models/local-canvas-store';
export const runtime = 'nodejs';
export async function GET(request: Request) {
  try { await authorizeEditorHostRequest(request); const canvases = await listLocalCanvasDocuments(); return Response.json({ canvases: canvases.map(canvas => ({ id: canvas.id, title: canvas.title })) }, { headers: { 'Cache-Control': 'no-store' } }); }
  catch (error) { return Response.json({ error: error instanceof Error ? error.message : '连接失败' }, { status: 403 }); }
}
