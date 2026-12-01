import { EditorCompanionWorkspace } from '@/components/editor-companion-workspace';

export const dynamic = 'force-dynamic';
export default async function EditorPage({ params }: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await params;
  return <EditorCompanionWorkspace sessionId={sessionId}/>;
}
