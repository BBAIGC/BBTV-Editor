import { EditorProjectError, readEditorProject, readEditorProjectRequest, saveEditorProject } from '@/lib/editor-projects';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ projectId: string }> };
export async function GET(_request: Request, context: Context) {
  try { return Response.json(await readEditorProject((await context.params).projectId), { headers: { 'Cache-Control': 'no-store' } }); }
  catch (error) { return Response.json({ error: error instanceof Error ? error.message : '无法打开剪辑工程。' }, { status: error instanceof EditorProjectError ? error.status : 400 }); }
}
export async function PUT(request: Request, context: Context) {
  try {
    if (!isValidLocalMutationOrigin(request)) return Response.json({ error: '请求来源无效。' }, { status: 403 });
    return Response.json(await saveEditorProject(await readEditorProjectRequest(request), (await context.params).projectId), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '无法保存剪辑工程。' }, { status: error instanceof EditorProjectError ? error.status : 400 }); }
}
