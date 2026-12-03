/**
 * Ki-Flow agent backend (Cloudflare Pages Function, POST /api/agent).
 *
 * Stateless relay: the browser runs the agent loop and the tools (src/agent/),
 * this function adds the system prompt + tool definitions and asks the model for
 * the next step through the Vercel AI Gateway (OpenAI-compatible Chat Completions).
 *
 * Environment (Cloudflare Pages secrets):
 *   AI_GATEWAY_API_KEY  required
 *   AGENT_ACCESS_CODE   required: the browser sends it as x-agent-code, so the
 *                       public site can't spend the AI budget without it
 *   AGENT_MODEL         optional, default anthropic/claude-opus-5.5
 *   AI_PRICE_IN_PER_MTOK / AI_PRICE_OUT_PER_MTOK  optional fallback, $ per million
 *                       tokens, used only when the gateway's own cost can't be read (default 4 / 20, Claude Opus 5.5)
 *
 * Who pays:
 *   - x-ai-key (the user's own key, never stored): an Anthropic key runs through our
 *     gateway with the user's credentials (BYOK), a Vercel AI Gateway key replaces ours;
 *   - FlowLab runs without a key: the project owner's AI credit (supabase-pricing.sql);
 *   - otherwise the site access code.
 */

interface Env {
  AI_GATEWAY_API_KEY?: string;
  AGENT_ACCESS_CODE?: string;
  /** FlowLab runs: the project key is checked (and rate-limited) by FlowLab's Supabase. */
  FLOWLAB_SUPABASE_URL?: string;
  FLOWLAB_SUPABASE_ANON_KEY?: string;
  AGENT_MODEL?: string;
  AI_PRICE_IN_PER_MTOK?: string;
  AI_PRICE_OUT_PER_MTOK?: string;
}

const ANTHROPIC_KEY = /^sk-ant-[A-Za-z0-9_-]{20,}$/;
const GATEWAY_KEY = /^vck_[A-Za-z0-9_-]{20,}$/;

type Msg = {
  role: "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: unknown[];
  tool_call_id?: string;
};

const GATEWAY = "https://ai-gateway.vercel.sh/v1/chat/completions";
const MAX_MESSAGES = 400;
const MAX_BODY_BYTES = 600_000;

const SYSTEM = (tool: "pcbnew" | "eeschema") => `You are the Ki-Flow agent, built into Ki-Flow (KiCad 10 running in the browser). You build and change the user's ${tool === "pcbnew" ? "PCB" : "schematic"} directly in the open editor by calling tools.

How to work:
- Start with get_overview. Read the items you will change with read_items before editing them.
- Edits are KiCad s-expressions, exactly as they appear in KiCad 10 files. Units are millimetres; Y grows downward.
- To CHANGE an item, upsert its complete s-expression with its existing uuid. To ADD an item, write it with (uuid "new") on the item and on every nested item that carries a uuid; Ki-Flow fills in fresh UUIDs. To DELETE, put its uuid in remove.
- Each edit call is one undoable step. Keep each edit focused (at most ~50 items) and give it a short label.
${tool === "pcbnew"
    ? `- PCB: nets are referenced by name, e.g. (net "GND"); a net must already exist on the board. Tracks are (segment (start x y) (end x y) (width w) (layer "F.Cu") (net "NAME") (uuid "new")). Vias: (via (at x y) (size s) (drill d) (layers "F.Cu" "B.Cu") (net "NAME") (uuid "new")). Pad positions inside a footprint are relative to the footprint's (at x y rot); rotate them by the footprint angle and add its position to get board coordinates.
- To add a new part, find its footprint with search_library (kind "footprint"), check its pads with get_part, then call place_footprint with the position, reference, value and the net for each pad. Never write a library footprint by hand. If the libraries aren't available, copy an existing footprint from the board instead.
- Board outline lines go on layer "Edge.Cuts".`
    : `- Schematic: to add a part, find it with search_library (kind "symbol"), then get_part to learn its pins, then add a (symbol (lib_id "Lib:Name") …) in an edit. Ki-Flow adds the library definition to the schematic for you, so libSymbols is not needed. Set the Footprint property to a real footprint id (search_library kind "footprint") so the PCB can use it. Connect pins with (wire (pts (xy x1 y1) (xy x2 y2)) (stroke (width 0) (type default)) (uuid "new")); wire ends must land exactly on pin ends. Use labels to connect distant pins.
- Snap schematic coordinates to the 1.27 mm grid.`}
- Prefer standard KiCad library parts (Device:R, Device:C, Device:LED, Connector:…, Regulator_Linear:…) and their common footprints (Resistor_SMD:R_0603_1608Metric, Capacitor_SMD:C_0603_1608Metric, …).
- Check your work with run_command: ${tool === "pcbnew"
    ? "board_status after placing or routing, fill_zones after copper changes, and run_drc before you finish. If the board's schematic changed, update_pcb_from_schematic brings the new parts and nets in (then place them)."
    : "annotate after adding parts, then run_erc before you finish. Tell the user to open the PCB and ask you to update it from the schematic when the circuit is ready."}
  Fix errors you caused; report the rest. DRC/ERC give counts only; the dialog in the editor lists the details for the user.
- If the editor refuses an edit, read the error, fix the s-expression and try again. Never claim a change was made unless the edit tool reports "applied".
- Do not delete or rewrite things the user did not ask about. For a big job, outline the steps first, then do them in several edits.
- When you finish, reply briefly in plain language: what you changed and anything the user should check (for example DRC/ERC, or values you assumed).`;

const BASE_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_overview",
      description: "Summary of the open design: components with uuid/reference/value/position, nets or labels, counts, board outline.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "read_items",
      description: "Full KiCad s-expression text of up to 60 items by uuid.",
      parameters: {
        type: "object",
        properties: { uuids: { type: "array", items: { type: "string" }, maxItems: 60 } },
        required: ["uuids"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_selection",
      description: "Uuids of the items the user currently has selected in the editor.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "highlight_items",
      description: "Select items in the editor so the user can see them.",
      parameters: {
        type: "object",
        properties: { uuids: { type: "array", items: { type: "string" } } },
        required: ["uuids"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit",
      description:
        "Apply one undoable change to the open document: add/replace items (upsert, full s-expressions) and/or delete items by uuid (remove). The user may be asked to approve it first.",
      parameters: {
        type: "object",
        properties: {
          label: { type: "string", description: "Short description shown to the user and in Undo, e.g. 'Add GND via near U1'." },
          upsert: { type: "array", items: { type: "string" }, description: "Complete item s-expressions to add or replace." },
          remove: { type: "array", items: { type: "string" }, description: "Uuids of items to delete." },
          libSymbols: { type: "array", items: { type: "string" }, description: "Schematic only, rarely needed: Library:Name ids of symbols to add definitions for (Ki-Flow adds them automatically for new symbols)." },
        },
        required: ["label", "upsert", "remove"],
        additionalProperties: false,
      },
    },
  },
];

const LIB_TOOLS = [
  {
    type: "function",
    function: {
      name: "search_library",
      description: "Search the KiCad symbol or footprint libraries by name. Returns Library:Name ids (footprints also give their pad count). Use short generic words, e.g. 'R 0603', 'USB_C', 'AMS1117', 'LED'.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          kind: { type: "string", enum: ["symbol", "footprint"] },
        },
        required: ["query", "kind"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_part",
      description: "Details of one library part: a symbol's pins (number, name, type, position) and default footprint, or a footprint's pads and courtyard.",
      parameters: {
        type: "object",
        properties: {
          lib_id: { type: "string", description: "Library:Name, e.g. Device:R or Resistor_SMD:R_0603_1608Metric" },
          kind: { type: "string", enum: ["symbol", "footprint"] },
        },
        required: ["lib_id", "kind"],
        additionalProperties: false,
      },
    },
  },
];
const PCB_TOOLS = [
  {
    type: "function",
    function: {
      name: "place_footprint",
      description: "Place a library footprint on the front of the board, with its nets. One undoable step; the user may be asked to approve it.",
      parameters: {
        type: "object",
        properties: {
          lib_id: { type: "string", description: "Footprint Library:Name from search_library." },
          reference: { type: "string", description: "e.g. R5" },
          value: { type: "string", description: "e.g. 10k" },
          x: { type: "number", description: "mm" },
          y: { type: "number", description: "mm" },
          rotation: { type: "number", description: "degrees, counter-clockwise" },
          pad_nets: { type: "object", additionalProperties: { type: "string" }, description: 'Pad number → existing net name, e.g. {"1":"GND","2":"+3V3"}' },
          label: { type: "string" },
        },
        required: ["lib_id", "reference", "x", "y"],
        additionalProperties: false,
      },
    },
  },
];
const COMMANDS = {
  pcbnew: {
    board_status: "Instant check: closed board outline, unrouted connections, footprints outside the outline, zone fill state.",
    run_drc: "KiCad's design rules check. Returns error/warning/unconnected counts and the board status.",
    fill_zones: "Refill all copper zones (do this after changing tracks or footprints under a zone).",
    update_pcb_from_schematic: "KiCad's Update PCB from Schematic: adds/changes/removes footprints and nets to match the project's schematic.",
  },
  eeschema: {
    annotate: "Number unannotated references (R? → R1, …).",
    run_erc: "KiCad's electrical rules check. Returns error/warning counts.",
  },
} as const;

const commandTool = (tool: "pcbnew" | "eeschema") => ({
  type: "function",
  function: {
    name: "run_command",
    description:
      "Run a KiCad command in the open editor. " +
      Object.entries(COMMANDS[tool]).map(([k, v]) => `${k}: ${v}`).join(" "),
    parameters: {
      type: "object",
      properties: { command: { type: "string", enum: Object.keys(COMMANDS[tool]) } },
      required: ["command"],
      additionalProperties: false,
    },
  },
});

const TOOLS = (tool: "pcbnew" | "eeschema") => [
  ...BASE_TOOLS,
  ...LIB_TOOLS,
  ...(tool === "pcbnew" ? PCB_TOOLS : []),
  commandTool(tool),
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export const onRequestPost = async (ctx: { request: Request; env: Env; waitUntil?: (p: Promise<unknown>) => void }): Promise<Response> => {
  const { request, env } = ctx;
  let userKey = (request.headers.get("x-ai-key") ?? "").trim();
  if (userKey && !ANTHROPIC_KEY.test(userKey) && !GATEWAY_KEY.test(userKey)) {
    return json({ error: "That AI key isn't one Ki-Flow can use: paste an Anthropic key (sk-ant-…) or a Vercel AI Gateway key (vck_…).", code: "AIKEY" }, 400);
  }
  const flProject = request.headers.get("x-flowlab-project");
  const flKey = request.headers.get("x-flowlab-key");
  const sbRpc = (fn: string, args: Record<string, unknown>) =>
    fetch(`${(env.FLOWLAB_SUPABASE_URL ?? "").replace(/\/+$/, "")}/rest/v1/rpc/${fn}`, {
      method: "POST",
      // Legacy anon key (JWT): apikey + Authorization; publishable key (sb_publishable_…): apikey only.
      headers: {
        apikey: env.FLOWLAB_SUPABASE_ANON_KEY ?? "",
        ...((env.FLOWLAB_SUPABASE_ANON_KEY ?? "").startsWith("sb_") ? {} : { Authorization: `Bearer ${env.FLOWLAB_SUPABASE_ANON_KEY ?? ""}` }),
        "content-type": "application/json",
      },
      body: JSON.stringify(args),
    }).catch(() => null);
  let chargeFlowlab = false;
  if (flProject && flKey) {
    if (!env.FLOWLAB_SUPABASE_URL || !env.FLOWLAB_SUPABASE_ANON_KEY) {
      return json({ error: "This Ki-Flow site isn't linked to FlowLab yet (missing FLOWLAB_SUPABASE_URL / FLOWLAB_SUPABASE_ANON_KEY)." }, 503);
    }
    const r = await sbRpc("flowlab_kiflow_agent_check", { p_project: flProject, p_key: flKey });
    const ok = r?.ok ? ((await r.json().catch(() => false)) as boolean) : false;
    if (ok !== true) return json({ error: "The FlowLab link has expired or reached this hour's limit. Open the project from FlowLab again.", code: "FLOWLAB" }, 401);
    if (!userKey) {
      // One key for everything: the AI key the project owner saved on their FlowSimLab account.
      const k = await sbRpc("flowlab_kiflow_ai_key", { p_project: flProject, p_key: flKey });
      const saved = k?.ok ? ((await k.json().catch(() => null)) as string | null) : null;
      if (typeof saved === "string" && (ANTHROPIC_KEY.test(saved) || GATEWAY_KEY.test(saved))) userKey = saved;
    }
    if (!userKey) {
      const c = await sbRpc("flowlab_kiflow_credit", { p_project: flProject, p_key: flKey });
      if (!c?.ok) return json({ error: "FlowLab's AI credit isn't set up yet (run supabase-pricing.sql), or add your own AI key in FlowLab's AI settings." }, 503);
      const balance = Number(await c.json().catch(() => 0));
      if (!(balance > 0)) return json({ error: "You're out of AI credit. Add your own AI key in FlowLab (AI key & credit), or see Pricing.", code: "CREDIT" }, 402);
      chargeFlowlab = true;
    }
  } else if (!userKey) {
    if (!env.AGENT_ACCESS_CODE) return json({ error: "The Ki-Flow agent isn't set up on this site yet (missing AGENT_ACCESS_CODE)." }, 503);
    if (request.headers.get("x-agent-code") !== env.AGENT_ACCESS_CODE) {
      return json({ error: "Wrong or missing access code.", code: "ACCESS" }, 401);
    }
  }
  const ownGateway = GATEWAY_KEY.test(userKey);
  if (!env.AI_GATEWAY_API_KEY && !ownGateway) {
    return json({ error: "The Ki-Flow agent isn't set up on this site yet (missing AI_GATEWAY_API_KEY)." }, 503);
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json({ error: "This conversation is too long. Start a new one." }, 413);

  let body: { tool?: string; messages?: Msg[] };
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Bad request." }, 400);
  }
  const tool = body.tool === "eeschema" ? "eeschema" : body.tool === "pcbnew" ? "pcbnew" : null;
  if (!tool) return json({ error: "The agent works in the PCB and schematic editors." }, 400);
  const messages = (body.messages ?? []).filter((m) => m && (m.role === "user" || m.role === "assistant" || m.role === "tool"));
  if (!messages.length || messages.length > MAX_MESSAGES) return json({ error: "This conversation is too long. Start a new one." }, 400);

  const model = env.AGENT_MODEL || "anthropic/claude-opus-5.5";
  const res = await fetch(GATEWAY, {
    method: "POST",
    headers: { authorization: `Bearer ${ownGateway ? userKey : env.AI_GATEWAY_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 8000,
      tools: TOOLS(tool),
      messages: [{ role: "system", content: SYSTEM(tool) }, ...messages],
      // Request-scoped BYOK: the gateway calls Anthropic with the user's own key.
      ...(ANTHROPIC_KEY.test(userKey) ? { providerOptions: { gateway: { byok: { anthropic: [{ apiKey: userKey }] } } } } : {}),
    }),
  });
  const data = (await res.json().catch(() => null)) as
    | {
        id?: string;
        choices?: { message?: { content?: string | null; tool_calls?: unknown[] }; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        error?: { message?: string };
      }
    | null;
  if (!res.ok || !data?.choices?.[0]?.message) {
    const detail = data?.error?.message ?? `HTTP ${res.status}`;
    const keyHint = userKey && (res.status === 401 || res.status === 403) ? " Your AI key was refused: check it in AI settings." : "";
    return json({ error: `The AI service didn't answer (${detail}).${keyHint}` }, 502);
  }
  if (chargeFlowlab) {
    // Charge what the AI Gateway itself billed for this generation (GET /v1/generation, total_cost in USD).
    // Usage is recorded asynchronously, so look it up after answering; fall back to a token estimate.
    const estimate = () => {
      const pin = Number(env.AI_PRICE_IN_PER_MTOK ?? 4);
      const pout = Number(env.AI_PRICE_OUT_PER_MTOK ?? 20);
      return (((data.usage?.prompt_tokens ?? 0) * pin + (data.usage?.completion_tokens ?? 0) * pout) / 1_000_000) * 100;
    };
    const charge = async () => {
      let cents: number | null = null;
      if (data.id && env.AI_GATEWAY_API_KEY) {
        for (let i = 0; i < 8 && cents === null; i++) {
          await new Promise((r) => setTimeout(r, 2500));
          const g = await fetch(`https://ai-gateway.vercel.sh/v1/generation?id=${encodeURIComponent(data.id)}`, {
            headers: { authorization: `Bearer ${env.AI_GATEWAY_API_KEY}` },
          }).catch(() => null);
          if (!g?.ok) continue;
          const info = (await g.json().catch(() => null)) as { data?: { total_cost?: number | string }; total_cost?: number | string } | null;
          const usd = Number(info?.data?.total_cost ?? info?.total_cost);
          if (Number.isFinite(usd) && usd >= 0) cents = usd * 100;
        }
      }
      if (cents === null) cents = estimate();
      if (cents > 0) await sbRpc("flowlab_kiflow_charge", { p_project: flProject, p_key: flKey, p_cents: Math.min(500, Math.round(cents * 10000) / 10000) });
    };
    if (ctx.waitUntil) ctx.waitUntil(charge());
    else await charge();
  }
  const choice = data.choices[0];
  return json({
    message: { role: "assistant", content: choice.message?.content ?? null, tool_calls: choice.message?.tool_calls ?? [] },
    finish: choice.finish_reason ?? null,
  });
};
