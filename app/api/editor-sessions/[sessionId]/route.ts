import { readCanvasClientIdFromCookie } from '@/lib/canvas-client-id';
import { EditorSessionError, getEditorSession, readEditorSessionRequest, updateEditorSession } from '@/lib/editor-sessions';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
function failure(error: unknown) { return Response.json({ error: error instanceof Error ? error.message : '剪辑会话操作失败。' }, { status: error instanceof EditorSessionError ? error.status : 500, headers }); }
async function access(request: Request) { const ownerId = await readCanvasClientIdFromCookie(); const token = request.headers.get('authorization')?.replace(/^Bearer /i, ''); return { ownerId, token }; }
export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try { return Response.json(await getEditorSession((await params).sessionId, await access(request)), { headers }); }
  catch (error) { return failure(error); }
}
export async function PATCH(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    if (!isValidLocalMutationOrigin(request)) throw new EditorSessionError('请求来源无效。', 403);
    return Response.json(await updateEditorSession((await params).sessionId, await access(request), await readEditorSessionRequest(request)), { headers });
  } catch (error) { return failure(error); }
}
export const POST = PATCH;
