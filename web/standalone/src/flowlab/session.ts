/**
 * A Ki-Flow run started from FlowLab (flowsimlab.com/flowlab).
 *
 * FlowLab opens `/flowlab/<projectId>?sb=<supabase url>&ak=<anon key>&tool=…&step=…#k=<key>&p=<prompt>`.
 * The project's files live in FlowLab's Supabase; Ki-Flow reads and saves them
 * through security-definer functions that check the short-lived project key
 * (supabase-flowlab.sql). The key and prompt travel in the URL fragment, so they
 * never reach a server log.
 */
export type FlowLabTool = "eeschema" | "pcbnew";

export interface FlowLabSession {
  project: string;
  key: string;
  sb: string;
  ak: string;
  tool: FlowLabTool;
  prompt?: string;
  /** Set once the project is open: the document being edited and its MEMFS project slug. */
  target?: string;
  slug?: string;
  /** Step index in FlowLab's list, or "all" for a full re-run. */
  step?: number | "all";
  /** Schematic run only: what to do on the board afterwards, in the same tab. */
  next?: string;
  /** Schematic run only: afterwards, update the board from the schematic (with `next` as its prompt, if any). */
  thenBoard?: boolean;
  /** Board run only: update the board from the schematic before the prompt. */
  updateFirst?: boolean;
  /** Schematic run: simulate with this SPICE analysis (".tran 10u 5m") after the build, and save the results. */
  sim?: string;
}

let current: FlowLabSession | null = null;
export const flowlabSession = () => current;
export const setFlowlabSession = (s: FlowLabSession | null) => {
  current = s;
};

export function readSession(projectId: string, loc: Location = window.location): FlowLabSession {
  const q = new URLSearchParams(loc.search);
  const h = new URLSearchParams(loc.hash.replace(/^#/, ""));
  const sb = (q.get("sb") ?? "").replace(/\/+$/, "");
  const ak = q.get("ak") ?? "";
  const key = h.get("k") ?? "";
  let host = "";
  try {
    const u = new URL(sb);
    host = u.protocol === "https:" ? u.hostname : "";
  } catch {
    host = "";
  }
  if (!/\.supabase\.(co|in)$/.test(host)) throw new Error("This link doesn't come from FlowLab (unknown data address).");
  if (!/^[0-9a-f-]{36}$/i.test(projectId) || !key || !ak) throw new Error("This FlowLab link is incomplete. Open it again from FlowLab.");
  const stepRaw = q.get("step");
  return {
    project: projectId,
    key,
    sb,
    ak,
    tool: q.get("tool") === "pcbnew" ? "pcbnew" : "eeschema",
    prompt: h.get("p") || undefined,
    next: h.get("p2") || undefined,
    thenBoard: h.get("b") === "1" || !!h.get("p2"),
    updateFirst: h.get("u") === "1",
    sim: (h.get("s") ?? "").trim().slice(0, 2000) || undefined,
    step: stepRaw === "all" ? "all" : stepRaw !== null && /^\d+$/.test(stepRaw) ? Number(stepRaw) : undefined,
  };
}

/** The same FlowLab run, continued on the board: reloads this tab in the PCB editor. */
export function boardPhaseUrl(s: FlowLabSession, loc: Location = window.location): string {
  const q = new URLSearchParams(loc.search);
  q.set("tool", "pcbnew");
  const h = new URLSearchParams({ k: s.key, u: "1", ...(s.next ? { p: s.next } : {}) });
  return `${loc.pathname}?${q}#${h}`;
}

export async function rpc<T>(s: FlowLabSession, fn: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${s.sb}/rest/v1/rpc/${fn}`, {
    method: "POST",
    // A legacy anon key (a JWT) also goes in Authorization; a publishable key (sb_publishable_…) only as apikey.
    headers: { apikey: s.ak, ...(s.ak.startsWith("sb_") ? {} : { Authorization: `Bearer ${s.ak}` }), "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try {
      msg = (JSON.parse(text) as { message?: string }).message ?? text;
    } catch {
      /* not JSON */
    }
    throw new Error(/key is invalid or expired/i.test(msg) ? "The FlowLab link has expired. Open the project from FlowLab again." : `FlowLab: ${msg.slice(0, 200)}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

export const reportStatus = (s: FlowLabSession, state: "running" | "done" | "error", message?: string) =>
  rpc(s, "flowlab_kiflow_status", {
    p_project: s.project,
    p_key: s.key,
    p_status: { state, message: message ?? "", ...(typeof s.step === "number" ? { step: s.step } : s.step === "all" ? { step: "all" } : {}) },
  }).catch(() => undefined);
