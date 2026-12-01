import { localSpeechStatus } from '@/lib/local-speech';
import { authorizeEditorHostRequest } from '@/lib/editor-host-link';
import { processVideoMedia } from '@/lib/video-tools';
import { getVideoUpscaleModels, upscaleLocalVideo } from '@/lib/video-model-tools';
import { getVideoProcessProgress, setVideoProcessProgress, validVideoProcessJobId } from '@/lib/video-process-progress';
import { isValidLocalMutationOrigin } from '@/lib/request-origin';
import { processVideoSubtitles } from '@/lib/video-subtitles';
import { previewVideoTool } from '@/lib/video-tool-preview';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: Request) {
  try {
    await authorizeEditorHostRequest(request); const query = new URL(request.url).searchParams;
    if (query.get('operation') === 'speech-status') return Response.json(await localSpeechStatus());
    if (query.get('operation') === 'upscale-models') { const { models, faceRestoration } = await getVideoUpscaleModels(); return Response.json({ models, faceRestoration }); }
    const id = query.get('jobId'); if (!validVideoProcessJobId(id)) throw new Error('处理任务无效。');
    return Response.json(getVideoProcessProgress(id) || { state: 'unknown', stage: '等待处理', progress: null });
  } catch (error) { return Response.json({ error: error instanceof Error ? error.message : '处理失败' }, { status: 400 }); }
}
export async function POST(request: Request) {
  let jobId: string | undefined;
  try {
    if (!isValidLocalMutationOrigin(request)) throw new Error('请求来源无效。'); await authorizeEditorHostRequest(request);
    const raw = await request.text(); if (raw.length > 32768) throw new Error('视频处理参数过长。'); const body = JSON.parse(raw), options = body.options;
    if (!options || typeof options.url !== 'string' || !(options.operation === 'vocal_separation' ? /^\/api\/local-media\/[a-f0-9-]{36}\.(mp4|webm|mov|wav|mp3|m4a|aac|ogg|weba|flac|opus)$/i : /^\/api\/local-media\/[a-f0-9-]{36}\.(mp4|webm|mov)$/i).test(options.url)) throw new Error('素材来源无效。');
    if (options.jobId && !validVideoProcessJobId(options.jobId)) throw new Error('处理任务无效。'); jobId = options.jobId;
    if (jobId) setVideoProcessProgress(jobId, { state: 'running', stage: '准备处理', progress: 0 });
    const result = body.preview === true ? await previewVideoTool(options, request.signal) : body.recognizeSubtitles === true ? await processVideoSubtitles({ sourceVideo: { url: options.url, source: 'uploaded' }, burn: false, style: options.style, sourceStart: options.sourceStart, window: options.window, audioStream: options.audioStream, language: options.language || 'auto', onProgress: async (done, total) => { if (jobId) setVideoProcessProgress(jobId, { progress: total ? done / total * 100 : 0 }); }, signal: request.signal, onStage: async stage => { if (jobId) setVideoProcessProgress(jobId, { stage }); } }) : body.upscale === true ? await upscaleLocalVideo(options, request.signal) : { outputs: await processVideoMedia(options, request.signal, (stage, progress) => { if (jobId) setVideoProcessProgress(jobId, { stage, progress: progress ?? null }); }) };
    if (jobId) setVideoProcessProgress(jobId, { state: 'success', stage: '处理完成', progress: 100 }); return Response.json(result);
  } catch (error) { if (jobId) setVideoProcessProgress(jobId, { state: 'error', stage: '处理失败', progress: null }); return Response.json({ error: error instanceof Error ? error.message : '处理失败。' }, { status: 400 }); }
}
