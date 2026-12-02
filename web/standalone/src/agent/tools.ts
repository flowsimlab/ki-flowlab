/**
 * Ki-Flow agent: the browser side of the agent's tools.
 *
 * The model (via functions/api/agent.ts) asks for these by name; they run here,
 * against the open editor: reads come from the shared document (rendered back to
 * KiCad s-expression text), writes go through the engine's plugin edit queue
 * (one undoable KiCad commit per edit, parsed and validated by the engine).
 */
import type * as Y from "yjs";
import { renderItem, yToDoc, type KicadDoc } from "@pcbjam/shared";
import { applyEdit, editModule, validateEdit, type EditOutcome, type EditRequest } from "@/plugins/edits";
import { selectItems } from "@/plugins/selection";
import { getLocalSelection } from "@/wasm/collab/local-selection";
import { libraryAvailable } from "./library";

export type AgentTool = "pcbnew" | "eeschema";

const MAX_LIST = 200; // entries per list in the overview
const MAX_ITEM_CHARS = 8000; // per item in read_items
const MAX_READ_CHARS = 48000; // per read_items call

const num = (s: string | undefined) => (s === undefined ? undefined : Number(s));
const q = (re: RegExp, text: string) => re.exec(text)?.[1];
const property = (name: string, text: string) => q(new RegExp(`\\(property\\s+"${name}"\\s+"((?:[^"\\\\]|\\\\.)*)"`), text);

function rootItems(doc: KicadDoc, type: string) {
  return Object.entries(doc.items).filter(([, it]) => it.type === type && it.parent === null).map(([id]) => id);
}

function bbox(points: [number, number][]) {
  if (!points.length) return null;
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  const r = (n: number) => Math.round(n * 1000) / 1000;
  return { minX: r(Math.min(...xs)), minY: r(Math.min(...ys)), maxX: r(Math.max(...xs)), maxY: r(Math.max(...ys)) };
}

function countTypes(doc: KicadDoc) {
  const counts: Record<string, number> = {};
  for (const it of Object.values(doc.items)) if (it.parent === null) counts[it.type] = (counts[it.type] ?? 0) + 1;
  return counts;
}

/** A compact picture of the open design: what the model needs to plan, not the whole file. */
export function overview(ydoc: Y.Doc, tool: AgentTool) {
  const doc = yToDoc(ydoc);
  const counts = countTypes(doc);
  const base = { editor: tool === "pcbnew" ? "PCB editor" : "Schematic editor", units: "mm", topLevelCounts: counts,
    kicadLibraries: libraryAvailable() ? "available: use search_library and get_part" : "not published on this site; reuse parts already in the design" };

  if (tool === "pcbnew") {
    const nets = new Set<string>();
    const footprints = rootItems(doc, "footprint").map((id) => {
      const text = renderItem(doc, id);
      for (const m of text.matchAll(/\(net\s+(?:\d+\s+)?"((?:[^"\\]|\\.)*)"\)/g)) if (m[1]) nets.add(m[1]);
      const at = /^\(footprint\s+"[^"]*"[\s\S]*?\(at\s+([-\d.]+)\s+([-\d.]+)(?:\s+([-\d.]+))?\)/.exec(text);
      return {
        uuid: id,
        ref: property("Reference", text),
        value: property("Value", text),
        footprint: q(/^\(footprint\s+"([^"]*)"/, text),
        layer: q(/\(layer\s+"([^"]+)"\)/, text),
        at: at ? [num(at[1]), num(at[2]), num(at[3]) ?? 0] : undefined,
        pads: (text.match(/\(pad\s/g) ?? []).length,
      };
    });
    const outline: [number, number][] = [];
    for (const [id, it] of Object.entries(doc.items)) {
      if (it.parent !== null || !it.type.startsWith("gr_")) continue;
      const text = renderItem(doc, id);
      if (!/\(layer\s+"Edge\.Cuts"\)/.test(text)) continue;
      for (const m of text.matchAll(/\((?:start|end|center|mid|xy)\s+([-\d.]+)\s+([-\d.]+)\)/g)) outline.push([Number(m[1]), Number(m[2])]);
    }
    return {
      ...base,
      boardOutlineBBox: bbox(outline),
      footprints: footprints.slice(0, MAX_LIST),
      footprintsTruncated: footprints.length > MAX_LIST,
      nets: [...nets].sort().slice(0, MAX_LIST * 2),
      tracks: (counts.segment ?? 0) + (counts.arc ?? 0),
      vias: counts.via ?? 0,
      zones: counts.zone ?? 0,
    };
  }

  const symbols = rootItems(doc, "symbol").map((id) => {
    const text = renderItem(doc, id);
    const at = /^\(symbol[\s\S]*?\(at\s+([-\d.]+)\s+([-\d.]+)(?:\s+([-\d.]+))?\)/.exec(text);
    return {
      uuid: id,
      ref: property("Reference", text),
      value: property("Value", text),
      libId: q(/\(lib_id\s+"([^"]*)"\)/, text),
      at: at ? [num(at[1]), num(at[2]), num(at[3]) ?? 0] : undefined,
    };
  });
  const labels: { uuid: string; type: string; text?: string }[] = [];
  for (const type of ["label", "global_label", "hierarchical_label"]) {
    for (const id of rootItems(doc, type)) labels.push({ uuid: id, type, text: q(/^\(\w+\s+"((?:[^"\\]|\\.)*)"/, renderItem(doc, id)) });
  }
  return {
    ...base,
    symbols: symbols.slice(0, MAX_LIST),
    symbolsTruncated: symbols.length > MAX_LIST,
    libSymbolsAvailable: Object.keys(ydocLibSymbols(ydoc)).slice(0, MAX_LIST),
    labels: labels.slice(0, MAX_LIST),
    wires: counts.wire ?? 0,
  };
}

/** Lib ids whose definitions the schematic already carries. */
export function schematicLibIds(ydoc: Y.Doc): Set<string> {
  return new Set(Object.keys(ydocLibSymbols(ydoc)));
}

/** Net name → code when the board writes numbered nets ((net 3 "GND")); null when nets are by name. */
export function boardNetCodes(ydoc: Y.Doc): Map<string, number> | null {
  const doc = yToDoc(ydoc);
  const codes = new Map<string, number>();
  let named = false;
  for (const id of Object.keys(doc.items)) {
    const it = doc.items[id]!;
    if (it.parent !== null || !["footprint", "segment", "via", "zone", "arc"].includes(it.type)) continue;
    const text = renderItem(doc, id);
    for (const m of text.matchAll(/\(net\s+(\d+\s+)?"((?:[^"\\]|\\.)*)"\)/g)) {
      if (m[1]) codes.set(m[2]!, Number(m[1]));
      else named = true;
    }
    if (codes.size > 0 || named) break;
  }
  return codes.size > 0 ? codes : null;
}

function ydocLibSymbols(ydoc: Y.Doc): Record<string, unknown> {
  // Library symbol definitions embedded in the schematic, keyed by lib id.
  const map = ydoc.getMap<string>("kdoc_libsymbols");
  const out: Record<string, unknown> = {};
  map.forEach((_v, k) => {
    out[k] = true;
  });
  return out;
}

/** Items as KiCad s-expression text, for the model to read or copy-and-modify. */
export function readItems(ydoc: Y.Doc, uuids: string[]) {
  const doc = yToDoc(ydoc);
  let total = 0;
  return uuids.slice(0, 60).map((uuid) => {
    if (!doc.items[uuid]) return { uuid, error: "not in this document" };
    let text = renderItem(doc, uuid);
    if (total >= MAX_READ_CHARS) return { uuid, error: "skipped: read fewer items at once" };
    if (text.length > MAX_ITEM_CHARS) text = text.slice(0, MAX_ITEM_CHARS) + "\n… (truncated)";
    total += text.length;
    return { uuid, type: doc.items[uuid].type, sexpr: text };
  });
}

/** Ids of whatever the user has selected in the editor. */
export function currentSelection() {
  return { selected: getLocalSelection().uuids.slice(0, 200) };
}

export async function highlight(uuids: string[]) {
  const r = await selectItems(uuids.slice(0, 500));
  return { selected: r.selected.length, missing: r.missing };
}

const UUID_PLACEHOLDER = /\((uuid|tstamp)\s+"?new"?\)/g;
const uuid = () => crypto.randomUUID();

export type ProposedEdit = { label: string; upsert: string[]; remove: string[]; libSymbols?: string[] };

/** Fill `(uuid "new")` placeholders and check the edit before showing or applying it. */
export function prepareEdit(input: ProposedEdit, tool: AgentTool): EditRequest {
  const edit: EditRequest = {
    label: (input.label || "Ki-Flow agent edit").slice(0, 100),
    upsert: (input.upsert ?? []).map((s) => ({ sexpr: String(s).replace(UUID_PLACEHOLDER, (_m, k) => `(${k} "${uuid()}")`) })),
    remove: (input.remove ?? []).map(String),
    ...(tool === "eeschema" && input.libSymbols?.length ? { libSymbols: input.libSymbols.map(String) } : {}),
  };
  validateEdit(edit, tool);
  return edit;
}

export async function runEdit(edit: EditRequest, signal: AbortSignal): Promise<EditOutcome> {
  const mod = editModule();
  if (!mod) throw new Error("This editor can't apply edits right now (still loading, or read-only).");
  return applyEdit(mod, edit, signal);
}
