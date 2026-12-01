import { readCanvasClientIdFromCookie } from '@/lib/canvas-client-id';
import { createEditorSession, EditorSessionError, listEditorSessions, readEditorSessionRequest } from '@/lib/editor-sessions';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
function failure(error: unknown) { return Response.json({ error: error instanceof Error ? error.message : '剪辑会话操作失败。' }, { status: error instanceof EditorSessionError ? error.status : 500, headers }); }
export async function POST(request: Request) {
  try {
    if (!isValidLocalMutationOrigin(request)) throw new EditorSessionError('请求来源无效。', 403);
    const ownerId = await readCanvasClientIdFromCookie(); if (!ownerId) throw new EditorSessionError('请刷新画布后重试。', 403);
    return Response.json(await createEditorSession(ownerId, await readEditorSessionRequest(request)), { headers });
  } catch (error) { return failure(error); }
}
export async function GET(request: Request) {
  try {
    const ownerId = await readCanvasClientIdFromCookie(); if (!ownerId) throw new EditorSessionError('请刷新画布后重试。', 403);
    return Response.json({ sessions: await listEditorSessions(ownerId, new URL(request.url).searchParams.get('canvasId') || undefined) }, { headers });
  } catch (error) { return failure(error); }
}
