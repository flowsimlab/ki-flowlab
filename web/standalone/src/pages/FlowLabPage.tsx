import * as React from "react";
import { useParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { WasmTool } from "@/components/WasmTool";
import { SAVE_COMMITTED, type SaveBytes } from "@/wasm/save-flow";
import { readSession, rpc, setFlowlabSession, type FlowLabSession } from "@/flowlab/session";

/**
 * A FlowLab project open in Ki-Flow: files come from FlowLab, every editor save
 * goes straight back to FlowLab, and a prompt sent from FlowLab runs in the
 * agent (AgentPanel picks the session up).
 */
interface Opened {
  session: FlowLabSession;
  name: string;
  files: { path: string; size: number }[];
  contents: Map<string, Uint8Array>;
  target?: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function FlowLabPage() {
  const { id = "" } = useParams();
  const [state, setState] = React.useState<{ opened?: Opened; error?: string }>({});

  React.useEffect(() => {
    let live = true;
    (async () => {
      const session = readSession(id);
      const data = await rpc<{ name: string; files: { path: string; content: string }[] }>(session, "flowlab_kiflow_open", {
        p_project: session.project,
        p_key: session.key,
      });
      const contents = new Map<string, Uint8Array>();
      for (const f of data.files) if (!f.path.startsWith(".flowlab/")) contents.set(f.path, enc.encode(f.content));
      const files = [...contents].map(([path, b]) => ({ path, size: b.length }));
      const ext = session.tool === "pcbnew" ? ".kicad_pcb" : ".kicad_sch";
      const target = files.find((f) => f.path.endsWith(ext) && !f.path.includes("/"))?.path ?? files.find((f) => f.path.endsWith(ext))?.path;
      if (!target) throw new Error(`This project has no ${ext} file yet.`);
      setFlowlabSession({ ...session, target, slug: `flowlab-${session.project.slice(0, 8)}` });
      if (live) {
        document.title = `${data.name} — Ki-Flow`;
        setState({ opened: { session, name: data.name, files, contents, target } });
      }
    })().catch((e) => live && setState({ error: e instanceof Error ? e.message : String(e) }));
    return () => {
      live = false;
    };
  }, [id]);

  const opened = state.opened;
  const fetchBytes = React.useCallback(
    async (p: string) => {
      const b = opened?.contents.get(p);
      if (!b) throw new Error(`not in this FlowLab project: ${p}`);
      return b;
    },
    [opened],
  );
  const saveBytes = React.useCallback<SaveBytes>(
    async (relPath, bytes) => {
      if (!opened) throw new Error("FlowLab project not open");
      await rpc(opened.session, "flowlab_kiflow_save", {
        p_project: opened.session.project,
        p_key: opened.session.key,
        p_path: relPath,
        p_content: dec.decode(bytes),
      });
      opened.contents.set(relPath, bytes);
      return SAVE_COMMITTED;
    },
    [opened],
  );

  if (state.error) {
    return (
      <div className="container max-w-xl py-16">
        <h1 className="mb-2 text-xl font-semibold">Couldn&apos;t open the FlowLab project</h1>
        <p className="text-sm text-muted-foreground">{state.error}</p>
      </div>
    );
  }
  if (!opened) {
    return (
      <div className="flex h-screen items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="animate-spin" size={16} /> Opening the FlowLab project…
      </div>
    );
  }
  return (
    <WasmTool
      tool={opened.session.tool}
      slug={`flowlab-${opened.session.project.slice(0, 8)}`}
      scopeId="flowlab"
      projectId={opened.session.project}
      files={opened.files}
      targetPath={opened.target}
      fetchBytes={fetchBytes}
      saveBytes={saveBytes}
    />
  );
}
