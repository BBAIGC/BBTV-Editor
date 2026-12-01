import { createEditorProcessSession, EditorSessionError, readEditorSessionRequest } from '@/lib/editor-sessions';
import { readCanvasClientIdFromCookie } from '@/lib/canvas-client-id';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
export const runtime = 'nodejs';
export async function POST(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  try {
    if (!isValidLocalMutationOrigin(request)) throw new EditorSessionError('请求来源无效。', 403);
    const { sessionId } = await context.params, token = request.headers.get('authorization')?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
    return Response.json(await createEditorProcessSession(sessionId, { token, ownerId: token ? undefined : await readCanvasClientIdFromCookie() }, await readEditorSessionRequest(request)), { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '无法打开剪辑工具' }, { status: error instanceof EditorSessionError ? error.status : 500 }); }
}
