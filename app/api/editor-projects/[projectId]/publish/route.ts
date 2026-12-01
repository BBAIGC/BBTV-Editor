import { readEditorProject } from '@/lib/editor-projects';
import { publishEditorProjectToCanvas, standaloneEditorHost, requestCanvasEditorHost } from '@/lib/editor-host-link';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
export const runtime = 'nodejs';
export async function GET(request: Request, { params }: { params: Promise<{ projectId: string }> }) {
  try {
    if (!standaloneEditorHost()) throw new Error('请从独立剪辑端同步。');
    await readEditorProject((await params).projectId);
    const id = new URL(request.url).searchParams.get('importId') || ''; if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('同步记录无效。');
    const response = await requestCanvasEditorHost(`/api/editor-host/publish?importId=${id}`, { signal: request.signal });
    return Response.json(await response.json(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '读取同步状态失败。' }, { status: 400 }); }
}
export async function POST(request: Request, { params }: { params: Promise<{ projectId: string }> }) {
  try {
    if (!isValidLocalMutationOrigin(request) || !standaloneEditorHost()) throw new Error('请从独立剪辑端同步。');
    const { projectId } = await params, project = await readEditorProject(projectId), body = await request.json();
    if (!project.resultMedia || typeof body.canvasId !== 'string' || body.canvasId.length > 160) throw new Error('请先保存成片并选择画布。');
    return Response.json(await publishEditorProjectToCanvas(body.canvasId, project.project, project.resultMedia, project.title, request.signal));
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '同步失败。' }, { status: 400 }); }
}
