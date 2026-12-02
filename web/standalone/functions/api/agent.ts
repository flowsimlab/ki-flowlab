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
 *   AGENT_MODEL         optional, default anthropic/claude-sonnet-5.5
 */

interface Env {
  AI_GATEWAY_API_KEY?: string;
  AGENT_ACCESS_CODE?: string;
  AGENT_MODEL?: string;
}

type Msg = {
  role: "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: unknown[];
  tool_call_id?: string;
};

const GATEWAY = "https://ai-gateway.vercel.sh/v1/chat/completions";
const MAX_MESSAGES = 80;
const MAX_BODY_BYTES = 600_000;

const SYSTEM = (tool: "pcbnew" | "eeschema") => `You are the Ki-Flow agent, built into Ki-Flow (KiCad 10 running in the browser). You build and change the user's ${tool === "pcbnew" ? "PCB" : "schematic"} directly in the open editor by calling tools.

How to work:
- Start with get_overview. Read the items you will change with read_items before editing them.
- Edits are KiCad s-expressions, exactly as they appear in KiCad 10 files. Units are millimetres; Y grows downward.
- To CHANGE an item, upsert its complete s-expression with its existing uuid. To ADD an item, write it with (uuid "new") on the item and on every nested item that carries a uuid; Ki-Flow fills in fresh UUIDs. To DELETE, put its uuid in remove.
- Each edit call is one undoable step. Keep each edit focused (at most ~50 items) and give it a short label.
${tool === "pcbnew"
    ? `- PCB: nets are referenced by name, e.g. (net "GND"); a net must already exist on the board. Tracks are (segment (start x y) (end x y) (width w) (layer "F.Cu") (net "NAME") (uuid "new")). Vias: (via (at x y) (size s) (drill d) (layers "F.Cu" "B.Cu") (net "NAME") (uuid "new")). Pad positions inside a footprint are relative to the footprint's (at x y rot); rotate them by the footprint angle and add its position to get board coordinates.
- To add a new footprint, prefer copying an existing footprint's full s-expression (read_items) and changing its position, reference and uuids. Only write a footprint from scratch for simple standard packages, and say so.
- Board outline lines go on layer "Edge.Cuts".`
    : `- Schematic: placed symbols reference library symbols by lib_id. A symbol whose lib_id is not in libSymbolsAvailable needs its full library definition in libSymbols (a (symbol "Lib:Name" …) form). Connect pins with (wire (pts (xy x1 y1) (xy x2 y2)) (stroke (width 0) (type default)) (uuid "new")); wire ends must land exactly on pin ends. Use labels to connect distant pins.
- Snap schematic coordinates to the 1.27 mm grid.`}
- If the editor refuses an edit, read the error, fix the s-expression and try again. Never claim a change was made unless the edit tool reports "applied".
- Do not delete or rewrite things the user did not ask about. For a big job, outline the steps first, then do them in several edits.
- When you finish, reply briefly in plain language: what you changed and anything the user should check (for example DRC/ERC, or values you assumed).`;

const TOOLS = [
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
          libSymbols: { type: "array", items: { type: "string" }, description: "Schematic only: library symbol definitions needed by new symbols." },
        },
        required: ["label", "upsert", "remove"],
        additionalProperties: false,
      },
    },
  },
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export const onRequestPost = async (ctx: { request: Request; env: Env }): Promise<Response> => {
  const { request, env } = ctx;
  if (!env.AI_GATEWAY_API_KEY || !env.AGENT_ACCESS_CODE) {
    return json({ error: "The Ki-Flow agent isn't set up on this site yet (missing AI_GATEWAY_API_KEY or AGENT_ACCESS_CODE)." }, 503);
  }
  if (request.headers.get("x-agent-code") !== env.AGENT_ACCESS_CODE) {
    return json({ error: "Wrong or missing access code.", code: "ACCESS" }, 401);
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

  const res = await fetch(GATEWAY, {
    method: "POST",
    headers: { authorization: `Bearer ${env.AI_GATEWAY_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: env.AGENT_MODEL || "anthropic/claude-sonnet-5.5",
      max_tokens: 8000,
      tools: TOOLS,
      messages: [{ role: "system", content: SYSTEM(tool) }, ...messages],
    }),
  });
  const data = (await res.json().catch(() => null)) as
    | { choices?: { message?: { content?: string | null; tool_calls?: unknown[] }; finish_reason?: string }[]; error?: { message?: string } }
    | null;
  if (!res.ok || !data?.choices?.[0]?.message) {
    const detail = data?.error?.message ?? `HTTP ${res.status}`;
    return json({ error: `The AI service didn't answer (${detail}).` }, 502);
  }
  const choice = data.choices[0];
  return json({
    message: { role: "assistant", content: choice.message?.content ?? null, tool_calls: choice.message?.tool_calls ?? [] },
    finish: choice.finish_reason ?? null,
  });
};
