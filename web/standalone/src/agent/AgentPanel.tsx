import * as React from "react";
import type * as Y from "yjs";
import { Bot, X, Send, Square, Check, SkipForward, KeyRound, RotateCcw, Loader2, ChevronDown, ChevronRight } from "lucide-react";
import {
  boardNetCodes, currentSelection, highlight, overview, prepareEdit, readItems, runEdit, schematicLibIds,
  type AgentTool, type ProposedEdit,
} from "./tools";
import {
  buildFootprint, describeFootprint, describeSymbol, expandLibSymbols, missingLibSymbols, searchLibrary,
  type PlaceFootprintArgs,
} from "./library";
import { COMMANDS, runCommand, type CommandName } from "./commands";
import { boardPhaseUrl, flowlabSession, reportStatus, rpc } from "@/flowlab/session";
import { memfsFilePath } from "@/wasm/constants";
import { buildNetlist, runSimulation, schematicSymbols, SIM_RESULT_PATH, type SimNet, type SimResult } from "@/flowlab/spice";
import type { EditRequest } from "@/plugins/edits";

/**
 * Ki-Flow agent panel: chat with an AI that builds in the open PCB or schematic.
 *
 * The loop runs here: each step asks /api/agent (Cloudflare Pages Function) for
 * the model's next message, runs any tool calls against the editor (src/agent/tools.ts)
 * and sends the results back. Edits are shown for approval unless the user turns
 * on "Apply changes automatically"; every applied edit is one Undo step.
 */

type ApiMessage = { role: "user" | "assistant" | "tool"; content?: string | null; tool_calls?: ToolCall[]; tool_call_id?: string };
type ToolCall = { id: string; type?: string; function: { name: string; arguments: string } };

type Entry =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "action"; text: string; ok: boolean }
  | { kind: "error"; text: string }
  | { kind: "approval"; id: number; title: string; summary: string; code?: string; state: "pending" | "applied" | "skipped" | "failed"; note?: string };

const CODE_KEY = "kiflow.agentCode";
const AIKEY_KEY = "kiflow.aiKey";
const isAiKey = (k: string) => /^(sk-ant-|vck_)[A-Za-z0-9_-]{20,}$/.test(k);
const AUTO_KEY = "kiflow.agentAutoApply";
const MAX_STEPS = 40;
const MAX_TOOL_RESULT = 60_000;
const MAX_SEND = 500_000;

const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string | null) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};

function trimForSend(messages: ApiMessage[]): ApiMessage[] {
  const out = messages.map((m) => ({ ...m }));
  let size = JSON.stringify(out).length;
  for (const m of out) {
    if (size <= MAX_SEND) break;
    if (m.role === "tool" && m.content && m.content.length > 200) {
      size -= m.content.length;
      m.content = '{"note":"older result trimmed to save space; call the tool again if you need it"}';
      size += m.content.length;
    }
  }
  return out;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function editCard(edit: EditRequest) {
  const parts = [`${plural(edit.upsert.length, "item")} to add or change`];
  if (edit.remove.length) parts.push(`${edit.remove.length} to delete`);
  if (edit.libSymbols?.length) parts.push(`${plural(edit.libSymbols.length, "library symbol")} added`);
  return {
    title: edit.label,
    summary: parts.join(", "),
    code: [...edit.upsert.map((u) => u.sexpr), ...edit.remove.map((r) => `remove ${r}`)].join("\n\n"),
  };
}

/**
 * Save the open document back to FlowLab: the editor serializes it to a scratch
 * file in its in-memory file system (the save function needs a path), and the
 * text goes to FlowLab as the project's file.
 */
/** The open document as KiCad text, serialized by the editor into a scratch file. */
function serializeDocument(tool: AgentTool): string {
  const fl = flowlabSession();
  if (!fl?.target || !fl.slug) throw new Error("No FlowLab project is open.");
  const w = globalThis as unknown as { Module?: Record<string, unknown>; FS?: { readFile(p: string, o: { encoding: "utf8" }): string; unlink?(p: string): void } };
  const fn = (tool === "pcbnew" ? w.Module?.kicadSaveBoard : w.Module?.kicadSaveSchematic) as ((path: string) => unknown) | undefined;
  if (typeof fn !== "function") throw new Error("This editor build can't save from the agent.");
  const fs = w.FS ?? (w.Module?.FS as typeof w.FS);
  if (!fs) throw new Error("The editor's file system isn't ready.");
  const scratch = `${memfsFilePath(fl.slug, fl.target)}.flowlab-save`;
  fn(scratch);
  const text = fs.readFile(scratch, { encoding: "utf8" });
  try {
    fs.unlink?.(scratch);
  } catch {
    /* scratch file already gone */
  }
  if (!text || !text.trimStart().startsWith("(")) throw new Error("The editor returned an empty document.");
  return text;
}

async function saveDocument(tool: AgentTool) {
  const fl = flowlabSession()!;
  const text = serializeDocument(tool);
  await rpc(fl, "flowlab_kiflow_save", { p_project: fl.project, p_key: fl.key, p_path: fl.target, p_content: text });
}

/** Simulate the open schematic with the FlowLab run's analysis and save the results to FlowLab. */
async function simulateForFlowLab(analysis: string): Promise<SimResult> {
  const fl = flowlabSession()!;
  const text = serializeDocument("eeschema");
  const mod = (globalThis as { Module?: { kicadSheetNets?: () => string } }).Module;
  const nets = JSON.parse(mod?.kicadSheetNets?.() ?? "[]") as SimNet[];
  const netlist = buildNetlist(fl.target ?? "FlowLab design", nets, schematicSymbols(text), analysis);
  const result = await runSimulation(netlist, analysis);
  await rpc(fl, "flowlab_kiflow_save", { p_project: fl.project, p_key: fl.key, p_path: SIM_RESULT_PATH, p_content: JSON.stringify(result) });
  return result;
}

export function AgentPanel({ doc, tool, readOnly }: { doc: Y.Doc | null; tool: AgentTool; readOnly: boolean }) {
  const fl = flowlabSession();
  const [open, setOpen] = React.useState(!!fl?.prompt);
  // The user's own AI key (BYOK): from the FlowLab link, or saved in this browser.
  // The user's own AI key (BYOK), entered here and kept only in this browser (never passed in links).
  const [aiKey, setAiKey] = React.useState(() => store.get(AIKEY_KEY) ?? "");
  const [keyFormOpen, setKeyFormOpen] = React.useState(false);
  const [keyDraft, setKeyDraft] = React.useState("");
  const [code, setCode] = React.useState(() => (fl ? "flowlab" : store.get(CODE_KEY) ?? (store.get(AIKEY_KEY) ? "byok" : "")));
  const [codeDraft, setCodeDraft] = React.useState("");
  const [auto, setAuto] = React.useState(() => !!fl?.prompt || store.get(AUTO_KEY) === "1");
  const [entries, setEntries] = React.useState<Entry[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [text, setText] = React.useState("");
  const messages = React.useRef<ApiMessage[]>([]);
  const abort = React.useRef<AbortController | null>(null);
  const approvals = React.useRef(new Map<number, (ok: boolean) => void>());
  const nextApproval = React.useRef(1);
  const autoRef = React.useRef(auto);
  autoRef.current = auto;
  const endRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [entries.length, busy]);

  const push = (e: Entry) => setEntries((xs) => [...xs, e]);
  const patchApproval = (id: number, patch: Partial<Extract<Entry, { kind: "approval" }>>) =>
    setEntries((xs) => xs.map((e) => (e.kind === "approval" && e.id === id ? { ...e, ...patch } : e)));

  const askApproval = (card: { title: string; summary: string; code?: string }, signal: AbortSignal) =>
    new Promise<{ id: number; ok: boolean }>((resolve) => {
      const id = nextApproval.current++;
      push({ kind: "approval", id, ...card, state: "pending" });
      const done = (ok: boolean) => {
        approvals.current.delete(id);
        resolve({ id, ok });
      };
      approvals.current.set(id, done);
      signal.addEventListener("abort", () => approvals.current.has(id) && done(false), { once: true });
    });

  async function applyProposed(proposed: ProposedEdit, signal: AbortSignal): Promise<unknown> {
    if (readOnly) return { error: "This document is read-only." };
    let edit: EditRequest;
    try {
      edit = prepareEdit(proposed, tool);
    } catch (e) {
      return { status: "error", error: e instanceof Error ? e.message : String(e) };
    }
    let approvalId: number | null = null;
    if (!autoRef.current) {
      const { id, ok } = await askApproval(editCard(edit), signal);
      approvalId = id;
      if (!ok) {
        patchApproval(id, { state: "skipped" });
        return { status: "skipped", note: "The user chose not to apply this edit. Ask before trying something similar." };
      }
    }
    try {
      const r = await runEdit(edit, signal);
      const summary = `${r.added.length} added, ${r.changed.length} changed, ${r.removed.length} removed`;
      if (approvalId !== null) patchApproval(approvalId, { state: "applied", note: summary });
      else push({ kind: "action", text: `${edit.label}: ${summary}`, ok: true });
      return r;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (approvalId !== null) patchApproval(approvalId, { state: "failed", note: msg });
      else push({ kind: "action", text: `${edit.label}: ${msg}`, ok: false });
      return { status: "error", error: msg };
    }
  }

  async function execTool(call: ToolCall, signal: AbortSignal): Promise<unknown> {
    let args: Record<string, unknown> = {};
    try {
      args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    } catch {
      return { error: "Arguments were not valid JSON." };
    }
    if (!doc) return { error: "No document is open." };
    switch (call.function.name) {
      case "get_overview": {
        const o = overview(doc, tool);
        push({ kind: "action", text: "Looked over the design", ok: true });
        return o;
      }
      case "read_items": {
        const uuids = Array.isArray(args.uuids) ? args.uuids.map(String) : [];
        push({ kind: "action", text: `Read ${uuids.length} item${uuids.length === 1 ? "" : "s"}`, ok: true });
        return readItems(doc, uuids);
      }
      case "get_selection":
        return currentSelection();
      case "highlight_items": {
        const uuids = Array.isArray(args.uuids) ? args.uuids.map(String) : [];
        try {
          const r = await highlight(uuids);
          push({ kind: "action", text: `Highlighted ${r.selected} item${r.selected === 1 ? "" : "s"}`, ok: true });
          return r;
        } catch (e) {
          return { error: e instanceof Error ? e.message : String(e) };
        }
      }
      case "search_library": {
        const kind = args.kind === "footprint" ? "footprint" : "symbol";
        const query = String(args.query ?? "");
        try {
          const r = await searchLibrary(query, kind);
          push({ kind: "action", text: `Searched ${kind}s for "${query}" (${r.results.length} found)`, ok: true });
          return r;
        } catch (e) {
          return { error: e instanceof Error ? e.message : String(e) };
        }
      }
      case "get_part": {
        const id = String(args.lib_id ?? "");
        try {
          const r = args.kind === "footprint" ? await describeFootprint(id) : await describeSymbol(id);
          push({ kind: "action", text: `Looked up ${id}`, ok: true });
          return r;
        } catch (e) {
          return { error: e instanceof Error ? e.message : String(e) };
        }
      }
      case "place_footprint": {
        if (tool !== "pcbnew") return { error: "place_footprint works in the PCB editor only." };
        const a = args as unknown as PlaceFootprintArgs;
        let sexpr: string;
        try {
          sexpr = await buildFootprint(a, boardNetCodes(doc));
        } catch (e) {
          return { status: "error", error: e instanceof Error ? e.message : String(e) };
        }
        return applyProposed({ label: a.label || `Place ${a.reference} (${a.lib_id})`, upsert: [sexpr], remove: [] }, signal);
      }
      case "run_command": {
        const name = String(args.command ?? "") as CommandName;
        const c = COMMANDS[name];
        if (!c) return { error: `Unknown command "${name}".` };
        if (c.changes && readOnly) return { error: "This document is read-only." };
        let approvalId: number | null = null;
        if (c.changes && !autoRef.current) {
          const { id, ok } = await askApproval({ title: c.label, summary: "Runs the KiCad command. Undo with Ctrl+Z." }, signal);
          approvalId = id;
          if (!ok) {
            patchApproval(id, { state: "skipped" });
            return { status: "skipped", note: "The user chose not to run this command." };
          }
        }
        try {
          const r = await runCommand(name, tool, signal);
          if (approvalId !== null) patchApproval(approvalId, { state: "applied", note: "done" });
          else push({ kind: "action", text: c.label, ok: true });
          return r;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (approvalId !== null) patchApproval(approvalId, { state: "failed", note: msg });
          else push({ kind: "action", text: `${c.label}: ${msg}`, ok: false });
          return { status: "error", error: msg };
        }
      }
      case "edit": {
        const proposed = args as unknown as ProposedEdit;
        if (tool === "eeschema") {
          try {
            const given = await expandLibSymbols((proposed.libSymbols ?? []).map(String));
            const auto = await missingLibSymbols((proposed.upsert ?? []).map(String), schematicLibIds(doc), given);
            proposed.libSymbols = [...given, ...auto];
          } catch (e) {
            return { status: "error", error: e instanceof Error ? e.message : String(e) };
          }
        }
        return applyProposed(proposed, signal);
      }
      default:
        return { error: `Unknown tool ${call.function.name}` };
    }
  }

  async function run(userText: string): Promise<"done" | "error" | "stopped"> {
    const ac = new AbortController();
    abort.current = ac;
    setBusy(true);
    messages.current.push({ role: "user", content: userText });
    push({ kind: "user", text: userText });
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        if (ac.signal.aborted) return "stopped";
        const res = await fetch("/api/agent", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(fl ? { "x-flowlab-project": fl.project, "x-flowlab-key": fl.key } : code !== "byok" ? { "x-agent-code": code } : {}),
            ...(aiKey ? { "x-ai-key": aiKey } : {}),
          },
          body: JSON.stringify({ tool, messages: trimForSend(messages.current) }),
          signal: ac.signal,
        });
        const data = (await res.json().catch(() => ({}))) as { message?: ApiMessage; error?: string; code?: string };
        if (!res.ok || !data.message) {
          if (data.code === "ACCESS") {
            store.set(CODE_KEY, null);
            setCode("");
          }
          if (data.code === "CREDIT") setKeyFormOpen(true);
          if (data.code === "AIKEY") {
            store.set(AIKEY_KEY, null);
            setAiKey("");
            if (code === "byok") setCode("");
          }
          push({ kind: "error", text: data.error ?? `The agent service failed (HTTP ${res.status}).` });
          messages.current.pop(); // drop the unanswered user turn so it can be resent
          return "error";
        }
        const m = data.message;
        messages.current.push({ role: "assistant", content: m.content ?? null, ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}) });
        if (m.content) push({ kind: "assistant", text: m.content });
        if (!m.tool_calls?.length) return "done";
        for (const call of m.tool_calls) {
          const result = ac.signal.aborted ? { status: "cancelled" } : await execTool(call, ac.signal);
          let content = JSON.stringify(result);
          if (content.length > MAX_TOOL_RESULT) content = content.slice(0, MAX_TOOL_RESULT) + "… (truncated)";
          messages.current.push({ role: "tool", tool_call_id: call.id, content });
        }
      }
      push({ kind: "error", text: `Stopped after ${MAX_STEPS} steps. Say "continue" to let it keep going.` });
      return "stopped";
    } catch (e) {
      if (!ac.signal.aborted) push({ kind: "error", text: e instanceof Error ? e.message : String(e) });
      return ac.signal.aborted ? "stopped" : "error";
    } finally {
      if (abort.current === ac) abort.current = null;
      setBusy(false);
    }
  }

  // A prompt sent from FlowLab: run it once the document is bound, then save
  // back to FlowLab and report the outcome there.
  const flStarted = React.useRef(false);
  // After a FlowLab run finishes cleanly, this tab closes itself (seconds left; null = staying open).
  const [closeIn, setCloseIn] = React.useState<number | null>(null);
  React.useEffect(() => {
    if (closeIn === null) return;
    if (closeIn <= 0) {
      window.close(); // allowed: FlowLab opened this tab
      return;
    }
    const t = setTimeout(() => setCloseIn((n) => (n === null ? null : n - 1)), 1000);
    return () => clearTimeout(t);
  }, [closeIn]);

  React.useEffect(() => {
    if (!fl || (!fl.prompt && !fl.updateFirst && !fl.sim) || !doc || flStarted.current || readOnly) return;
    flStarted.current = true;
    setOpen(true);
    void (async () => {
      const chained = tool === "eeschema" && fl.thenBoard;
      await reportStatus(
        fl,
        "running",
        tool === "pcbnew" && fl.updateFirst ? "Ki-Flow is updating the board" : fl.prompt ? "Ki-Flow agent is working" : "Ki-Flow is simulating",
      );
      let outcome: "done" | "error" | "stopped" = "done";
      if (tool === "pcbnew" && fl.updateFirst) {
        // Bring the schematic's parts and connections onto the board first.
        try {
          await runCommand("update_pcb_from_schematic", "pcbnew", new AbortController().signal);
          push({ kind: "action", text: "Updated the PCB from the schematic", ok: true });
        } catch (e) {
          push({ kind: "error", text: `Couldn't update the PCB from the schematic: ${e instanceof Error ? e.message : String(e)}` });
          outcome = "error";
        }
      }
      let builtNote = "";
      if (fl.prompt && outcome === "done") {
        // Unattended: nobody is there to answer questions, so the agent must build, not ask.
        const snapshot = () => {
          try {
            return serializeDocument(tool);
          } catch {
            return null;
          }
        };
        const before = snapshot();
        outcome = await run(
          `${fl.prompt}\n\n(This FlowLab run is unattended: don't ask questions or wait for a reply. Make sensible choices, build it now with your tools, then summarise.)`,
        );
        let after = snapshot();
        if (outcome === "done" && before !== null && after === before) {
          push({ kind: "action", text: "Nothing changed yet; asking the agent to build it now", ok: true });
          outcome = await run("You haven't changed the document yet. Build what was asked now, using your tools (add parts, wire them, then check). Don't ask questions.");
          after = snapshot();
        }
        const last = [...messages.current].reverse().find((m) => m.role === "assistant" && m.content)?.content?.trim() ?? "";
        if (outcome === "done" && before !== null && after === before) {
          const why = `The agent finished without changing the ${tool === "pcbnew" ? "board" : "schematic"}.${last ? ` It said: ${last.slice(0, 400)}` : ""}`;
          push({ kind: "error", text: why });
          await reportStatus(fl, "error", why);
          return; // keep this tab open so the conversation can be read
        }
        if (after && tool === "eeschema") {
          const n = schematicSymbols(after).length;
          builtNote = `: ${n} part${n === 1 ? "" : "s"} in the schematic`;
        }
        if (last) builtNote += `. ${last.replace(/\s+/g, " ").slice(0, 300)}`;
      }
      try {
        await saveDocument(tool);
        push({ kind: "action", text: "Saved to FlowLab", ok: true });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        push({ kind: "error", text: `Couldn't save to FlowLab: ${msg}` });
        await reportStatus(fl, "error", `Couldn't save: ${msg}`);
        return;
      }
      let simNote = "";
      if (tool === "eeschema" && fl.sim && outcome === "done") {
        // Simulate what was just built; a failed simulation is reported but doesn't fail the build.
        await reportStatus(fl, "running", "Simulating in Ki-Flow");
        try {
          const r = await simulateForFlowLab(fl.sim);
          push(r.ok ? { kind: "action", text: `Simulated (${fl.sim.split("\n")[0]}); results are in FlowLab`, ok: true } : { kind: "error", text: `Simulation failed: ${r.error}` });
          simNote = r.ok ? "; simulated" : `; simulation failed: ${r.error}`;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          push({ kind: "error", text: `Simulation failed: ${msg}` });
          simNote = `; simulation failed: ${msg}`;
        }
      }
      if (outcome === "done" && chained) {
        // Same run, next phase: the board. Reloads this tab in the PCB editor.
        await reportStatus(fl, "running", "Schematic done; now updating the board");
        push({ kind: "action", text: "Schematic done. Opening the board…", ok: true });
        window.location.replace(boardPhaseUrl(fl));
        return;
      }
      const what =
        (tool === "pcbnew" ? (fl.prompt ? "Built in Ki-Flow (schematic and board)" : "Board updated from the schematic") : fl.prompt ? "Built in Ki-Flow" : "Simulated in Ki-Flow") +
        builtNote +
        simNote;
      await reportStatus(
        fl,
        outcome === "done" ? "done" : "error",
        outcome === "done" ? what : outcome === "stopped" ? "Stopped before finishing; partial result saved" : "Ki-Flow hit an error; partial result saved",
      );
      if (outcome === "done") setCloseIn(6);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc]);

  const stop = () => {
    abort.current?.abort();
    push({ kind: "error", text: "Stopped." });
  };
  const reset = () => {
    abort.current?.abort();
    messages.current = [];
    setEntries([]);
  };
  const submit = () => {
    const t = text.trim();
    if (!t || busy) return;
    setText("");
    void run(t);
  };

  const placeholder =
    tool === "pcbnew"
      ? "e.g. Add a GND via next to each decoupling capacitor"
      : "e.g. Add a 10k pull-up from the reset pin to 3V3";

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="fixed bottom-14 right-4 z-[70] flex items-center gap-2 rounded-full bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground shadow-lg hover:opacity-90"
        aria-label="Open the Ki-Flow agent"
      >
        <Bot size={16} /> Agent
      </button>
    );
  }

  return (
    <section
      aria-label="Ki-Flow agent"
      className="fixed bottom-14 right-4 z-[70] flex h-[min(560px,70vh)] w-[min(400px,calc(100vw-2rem))] flex-col overflow-hidden rounded-lg border bg-card text-card-foreground shadow-2xl"
    >
      <header className="flex items-center gap-2 border-b px-3 py-2">
        <Bot size={16} className="text-primary" />
        <span className="text-sm font-semibold">Ki-Flow agent</span>
        <span className="text-xs text-muted-foreground">{tool === "pcbnew" ? "PCB" : "Schematic"}</span>
        <button type="button" onClick={reset} className="ml-auto rounded p-1 text-muted-foreground hover:text-foreground" title="New conversation" aria-label="New conversation">
          <RotateCcw size={14} />
        </button>
        <button type="button" onClick={() => setOpen(false)} className="rounded p-1 text-muted-foreground hover:text-foreground" aria-label="Close the agent">
          <X size={16} />
        </button>
      </header>

      {!code ? (
        <form
          className="flex flex-1 flex-col justify-center gap-3 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            const c = codeDraft.trim();
            if (!c) return;
            if (isAiKey(c)) {
              store.set(AIKEY_KEY, c);
              setAiKey(c);
              setCode("byok");
            } else {
              store.set(CODE_KEY, c);
              setCode(c);
            }
            setCodeDraft("");
          }}
        >
          <KeyRound size={20} className="text-primary" />
          <p className="text-sm font-medium">The agent is in early access.</p>
          <p className="text-xs text-muted-foreground">
            Enter your access code, or use your own AI key (an Anthropic sk-ant-… or Vercel AI Gateway vck_… key). Your key stays in this browser and is sent only with agent requests.
          </p>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Access code or AI key
            <input
              type="password"
              value={codeDraft}
              onChange={(e) => setCodeDraft(e.target.value)}
              autoComplete="off"
              className="rounded border bg-background px-2 py-1.5 text-sm text-foreground"
            />
          </label>
          <button type="submit" className="rounded bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90">
            Continue
          </button>
        </form>
      ) : (
        <>
          <div className="flex-1 space-y-2 overflow-y-auto p-3 text-sm">
            {entries.length === 0 && (
              <p className="text-muted-foreground">
                Tell the agent what to build or change in this {tool === "pcbnew" ? "board" : "schematic"}. Every change is one Undo step
                {auto ? "." : ", and you approve each one before it's applied."}
              </p>
            )}
            {entries.length === 0 && aiKey && (
              <p className="text-xs text-muted-foreground">
                Using your own AI key (…{aiKey.slice(-4)}).{" "}
                <button
                  type="button"
                  className="underline hover:text-foreground"
                  onClick={() => {
                    store.set(AIKEY_KEY, null);
                    setAiKey("");
                    if (code === "byok") setCode("");
                  }}
                >
                  Forget it
                </button>
              </p>
            )}
            {fl && !aiKey && !keyFormOpen && entries.length === 0 && (
              <p className="text-xs text-muted-foreground">
                Runs use your FlowLab AI credit.{" "}
                <button type="button" className="underline hover:text-foreground" onClick={() => setKeyFormOpen(true)}>
                  Use my own AI key
                </button>
              </p>
            )}
            {fl && !aiKey && keyFormOpen && (
              <form
                className="flex flex-col gap-2 rounded border p-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const k = keyDraft.trim();
                  if (!isAiKey(k)) return;
                  store.set(AIKEY_KEY, k);
                  setAiKey(k);
                  setKeyDraft("");
                  setKeyFormOpen(false);
                }}
              >
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  Your AI key (Anthropic sk-ant-… or Vercel AI Gateway vck_…). It stays in this browser.
                  <input
                    type="password"
                    value={keyDraft}
                    onChange={(e) => setKeyDraft(e.target.value)}
                    autoComplete="off"
                    className="rounded border bg-background px-2 py-1.5 text-sm text-foreground"
                  />
                </label>
                <div className="flex gap-2">
                  <button type="submit" disabled={!isAiKey(keyDraft.trim())} className="rounded bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50">
                    Use this key
                  </button>
                  <button type="button" className="text-xs underline" onClick={() => setKeyFormOpen(false)}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
            {closeIn !== null && (
              <div className="flex items-center justify-between gap-2 rounded border border-green-600/40 bg-green-600/10 p-2 text-xs">
                <span>{closeIn > 0 ? `Saved to FlowLab. This tab closes in ${closeIn} s.` : "Saved to FlowLab. You can close this tab."}</span>
                {closeIn > 0 && (
                  <button type="button" className="underline" onClick={() => setCloseIn(null)}>
                    Keep open
                  </button>
                )}
              </div>
            )}
            {entries.map((e, i) => (
              <EntryView key={i} entry={e} onDecide={(id, ok) => approvals.current.get(id)?.(ok)} />
            ))}
            {busy && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 size={14} className="animate-spin" /> Working…
              </div>
            )}
            <div ref={endRef} />
          </div>
          <div className="border-t p-2">
            <label className="mb-2 flex items-center gap-2 px-1 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={auto}
                onChange={(e) => {
                  setAuto(e.target.checked);
                  store.set(AUTO_KEY, e.target.checked ? "1" : null);
                }}
              />
              Apply changes automatically
            </label>
            <div className="flex gap-2">
              <label htmlFor="kiflow-agent-input" className="sr-only">Message</label>
              <textarea
                id="kiflow-agent-input"
                rows={2}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    submit();
                  }
                  e.stopPropagation(); // keep typing out of KiCad's hotkeys
                }}
                onKeyUp={(e) => e.stopPropagation()}
                placeholder={readOnly ? "This document is read-only" : placeholder}
                disabled={readOnly}
                className="min-w-0 flex-1 resize-none rounded border bg-background px-2 py-1.5 text-sm"
              />
              {busy ? (
                <button type="button" onClick={stop} className="flex items-center gap-1 rounded border px-3 text-sm" aria-label="Stop">
                  <Square size={14} /> Stop
                </button>
              ) : (
                <button
                  type="button"
                  onClick={submit}
                  disabled={!text.trim() || readOnly}
                  className="flex items-center gap-1 rounded bg-primary px-3 text-sm font-medium text-primary-foreground disabled:opacity-50"
                  aria-label="Send"
                >
                  <Send size={14} />
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function EntryView({ entry, onDecide }: { entry: Entry; onDecide: (id: number, ok: boolean) => void }) {
  const [showCode, setShowCode] = React.useState(false);
  switch (entry.kind) {
    case "user":
      return <div className="ml-8 whitespace-pre-wrap rounded bg-primary px-3 py-2 text-primary-foreground">{entry.text}</div>;
    case "assistant":
      return <div className="mr-4 whitespace-pre-wrap rounded bg-muted px-3 py-2">{entry.text}</div>;
    case "action":
      return (
        <div className={`flex items-center gap-1.5 text-xs ${entry.ok ? "text-muted-foreground" : "text-destructive"}`}>
          {entry.ok ? <Check size={12} /> : <X size={12} />} {entry.text}
        </div>
      );
    case "error":
      return <div className="text-xs text-destructive" role="alert">{entry.text}</div>;
    case "approval": {
      return (
        <div className="rounded border p-2">
          <div className="text-xs font-semibold">{entry.title}</div>
          <div className="text-xs text-muted-foreground">{entry.summary}</div>
          {entry.code && (
            <button type="button" onClick={() => setShowCode((s) => !s)} className="mt-1 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
              {showCode ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Details
            </button>
          )}
          {entry.code && showCode && (
            <pre className="mt-1 max-h-40 overflow-auto rounded bg-muted p-2 text-[11px] leading-snug">{entry.code}</pre>
          )}
          {entry.state === "pending" ? (
            <div className="mt-2 flex gap-2">
              <button type="button" onClick={() => onDecide(entry.id, true)} className="flex items-center gap-1 rounded bg-primary px-3 py-1 text-xs font-medium text-primary-foreground">
                <Check size={12} /> Apply
              </button>
              <button type="button" onClick={() => onDecide(entry.id, false)} className="flex items-center gap-1 rounded border px-3 py-1 text-xs">
                <SkipForward size={12} /> Skip
              </button>
            </div>
          ) : (
            <div className={`mt-1 text-xs ${entry.state === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
              {entry.state === "applied" ? `Applied${entry.note && entry.note !== "done" ? `: ${entry.note}` : ""}. Undo with Ctrl+Z.` : entry.state === "skipped" ? "Skipped." : `Not applied: ${entry.note}`}
            </div>
          )}
        </div>
      );
    }
  }
}
