import { authorizeEditorHostRequest, queueEditorCanvasImport, readEditorCanvasImportStatus } from '@/lib/editor-host-link';
import { findLocalCanvasDocumentById } from '@/shared/models/local-canvas-store';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
export const runtime = 'nodejs';
export async function GET(request: Request) {
  try { await authorizeEditorHostRequest(request); return Response.json(await readEditorCanvasImportStatus(new URL(request.url).searchParams.get('importId') || ''), { headers: { 'Cache-Control': 'no-store' } }); }
  catch (error) { return Response.json({ error: error instanceof Error ? error.message : '无法读取同步状态。' }, { status: 400 }); }
}
export async function POST(request: Request) {
  try {
    if (!isValidLocalMutationOrigin(request)) throw new Error('请求来源无效。'); await authorizeEditorHostRequest(request);
    const raw = await request.text(); if (raw.length > 4 * 1024 ** 2) throw new Error('工程内容过大。'); const body = JSON.parse(raw);
    if (!await findLocalCanvasDocumentById(String(body.canvasId || ''))) throw new Error('画布已不存在。');
    return Response.json(await queueEditorCanvasImport(body));
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '画布同步失败' }, { status: 400 }); }
}
