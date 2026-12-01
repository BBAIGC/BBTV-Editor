import { acknowledgeEditorCanvasImport, listEditorCanvasImports } from '@/lib/editor-host-link';
import { readCanvasClientIdFromCookie } from '@/lib/canvas-client-id';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
export const runtime = 'nodejs';
export async function GET(request: Request) {
  if (!await readCanvasClientIdFromCookie()) return Response.json({ error: '请刷新画布。' }, { status: 403 });
  const canvasId = new URL(request.url).searchParams.get('canvasId'); if (!canvasId || canvasId.length > 160) return Response.json({ error: '画布无效。' }, { status: 400 });
  return Response.json({ imports: await listEditorCanvasImports(canvasId) }, { headers: { 'Cache-Control': 'no-store' } });
}
export async function POST(request: Request) {
  if (!isValidLocalMutationOrigin(request) || !await readCanvasClientIdFromCookie()) return Response.json({ error: '请求无效。' }, { status: 403 });
  try { const body = await request.json(); await acknowledgeEditorCanvasImport(body.id); return Response.json({ ok: true }); }
  catch { return Response.json({ error: '导入记录无效。' }, { status: 400 }); }
}
