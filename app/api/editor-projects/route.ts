import { EditorProjectError, listEditorProjects, readEditorProjectRequest, saveEditorProject } from '@/lib/editor-projects';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET() {
  try { return Response.json({ projects: await listEditorProjects() }, { headers: { 'Cache-Control': 'no-store' } }); }
  catch (error) { return Response.json({ error: error instanceof Error ? error.message : '无法读取剪辑工程。' }, { status: error instanceof EditorProjectError ? error.status : 400 }); }
}
export async function POST(request: Request) {
  try {
    if (!isValidLocalMutationOrigin(request)) return Response.json({ error: '请求来源无效。' }, { status: 403 });
    return Response.json(await saveEditorProject(await readEditorProjectRequest(request)), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '无法保存剪辑工程。' }, { status: error instanceof EditorProjectError ? error.status : 400 }); }
}
