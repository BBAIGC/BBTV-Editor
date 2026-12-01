import { authorizeEditorHostRequest } from '@/lib/editor-host-link';
import { readLocalMediaForm, saveLocalMedia } from '@/lib/local-media';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    if (!isValidLocalMutationOrigin(request)) throw new Error('请求来源无效。'); await authorizeEditorHostRequest(request);
    const form = await readLocalMediaForm(request), file = form.get('file'), kind = form.get('kind');
    if (!(file instanceof File) || !['audio', 'video'].includes(String(kind))) throw new Error('媒体文件无效。');
    return Response.json({ media: await saveLocalMedia(file, { expectedKind: kind as 'audio' | 'video' }) });
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '素材传输失败' }, { status: 400 }); }
}
