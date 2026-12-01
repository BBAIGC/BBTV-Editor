import { createStandaloneEditorSession, EditorSessionError, readEditorSessionRequest } from '@/lib/editor-sessions';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    if (!isValidLocalMutationOrigin(request)) throw new EditorSessionError('请求来源无效。', 403);
    return Response.json(await createStandaloneEditorSession(await readEditorSessionRequest(request)), { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '无法打开剪辑工具' }, { status: error instanceof EditorSessionError ? error.status : 500 }); }
}
