/**
 * KiCad commands the agent can run: the same actions as the menus, driven the
 * way a person would. The engine runs a tool action by name
 * (`Module.kicadTestRunAction`); the dialogs it opens are wx windows whose
 * buttons are real DOM elements, so a run presses the dialog's own button and
 * waits for the engine's editor event (overlay/editor-events.ts) or for the
 * board to settle.
 */
import { EDITOR_EVENT } from "@/overlay/editor-events";
import { readBoardStatus } from "@/overlay/board-status";
import type { AgentTool } from "./tools";

type Mod = { kicadTestRunAction?: (name: string) => unknown; kicadOpenFileBusy?: () => boolean };
const mod = () => (globalThis as { Module?: Mod }).Module;

export type CommandName = "run_drc" | "fill_zones" | "update_pcb_from_schematic" | "run_erc" | "annotate" | "board_status";

export const COMMANDS: Record<CommandName, { tool: AgentTool; changes: boolean; label: string }> = {
  board_status: { tool: "pcbnew", changes: false, label: "Check the board" },
  run_drc: { tool: "pcbnew", changes: false, label: "Run the design rules check (DRC)" },
  fill_zones: { tool: "pcbnew", changes: true, label: "Fill all copper zones" },
  update_pcb_from_schematic: { tool: "pcbnew", changes: true, label: "Update the PCB from the schematic" },
  run_erc: { tool: "eeschema", changes: false, label: "Run the electrical rules check (ERC)" },
  annotate: { tool: "eeschema", changes: true, label: "Annotate the schematic (number unnumbered parts)" },
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(new DOMException("Stopped", "AbortError"))), { once: true });
  });

function runAction(name: string) {
  const m = mod();
  if (!m?.kicadTestRunAction) throw new Error("This build of the editor can't run KiCad commands.");
  if (m.kicadOpenFileBusy?.()) throw new Error("The editor is busy. Try again in a moment.");
  m.kicadTestRunAction(name);
}

function visibleButton(text: string): HTMLButtonElement | null {
  for (const b of document.querySelectorAll<HTMLButtonElement>("button.wx-dom-control")) {
    if (b.textContent?.trim() === text && b.getBoundingClientRect().width > 0 && !b.disabled) return b;
  }
  return null;
}

async function waitFor<T>(get: () => T | null | undefined, ms: number, signal: AbortSignal, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(150, signal);
  }
}

/** Resolves with the next editor event matching `pick`. */
function nextEvent<T>(pick: (d: Record<string, unknown>) => T | null, ms: number, signal: AbortSignal, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener(EDITOR_EVENT, on);
    };
    const on = (ev: Event) => {
      const v = pick(((ev as CustomEvent).detail ?? {}) as Record<string, unknown>);
      if (v) {
        done();
        resolve(v);
      }
    };
    const timer = setTimeout(() => (done(), reject(new Error(`Timed out waiting for ${what}.`))), ms);
    signal.addEventListener("abort", () => (done(), reject(new DOMException("Stopped", "AbortError"))), { once: true });
    window.addEventListener(EDITOR_EVENT, on);
  });
}

const nm = (v: number) => Math.round(v / 1000) / 1000; // board IU (nm) → mm

function boardStatus() {
  const s = readBoardStatus();
  if (!s) return { error: "No board is open." };
  const outside = s.footprints.filter((f) => !f.inside);
  return {
    outlineClosed: s.outlineClosed,
    unroutedConnections: s.unrouted,
    tracks: s.tracks,
    vias: s.vias,
    footprints: s.footprints.length,
    footprintsOutsideOutline: outside.map((f) => ({ ref: f.ref, uuid: f.uuid, at: [nm(f.x), nm(f.y)] })).slice(0, 50),
    zones: s.zones.map((z) => ({ net: z.net, layers: z.layers, filled: z.filled })),
  };
}

async function runCheck(kind: "drc" | "erc", signal: AbortSignal) {
  const action = kind === "drc" ? "pcbnew.DRCTool.runDRC" : "eeschema.InspectionTool.runERC";
  const button = kind === "drc" ? "Run DRC" : "Run ERC";
  runAction(action);
  const run = await waitFor(() => visibleButton(button), 8000, signal, `the ${kind.toUpperCase()} dialog`);
  const finished = nextEvent(
    (d) => (d.type === "checkFinished" && d.kind === kind ? d : null),
    180_000,
    signal,
    `the ${kind.toUpperCase()} to finish`,
  );
  run.click();
  const r = await finished;
  return {
    errors: r.errors,
    warnings: r.warnings,
    ...(kind === "drc" ? { unconnected: r.unconnected } : {}),
    note: `The ${kind.toUpperCase()} dialog is open in the editor with the full list; the user can click a violation to see it. Only the counts are available to you.`,
  };
}

/** Press `confirm` in the dialog an action opens, give the engine time to apply, then close it. */
async function runDialog(action: string, confirm: string, signal: AbortSignal, settleMs: number) {
  runAction(action);
  const b = await waitFor(() => visibleButton(confirm), 8000, signal, `the "${confirm}" button`);
  b.click();
  await sleep(settleMs, signal);
  visibleButton("Close")?.click();
}

export async function runCommand(name: CommandName, tool: AgentTool, signal: AbortSignal): Promise<unknown> {
  const c = COMMANDS[name];
  if (!c) throw new Error(`Unknown command ${name}`);
  if (c.tool !== tool) throw new Error(`${name} works in the ${c.tool === "pcbnew" ? "PCB" : "schematic"} editor only.`);
  switch (name) {
    case "board_status":
      return boardStatus();
    case "run_drc":
      return { ...(await runCheck("drc", signal)), board: boardStatus() };
    case "run_erc":
      return runCheck("erc", signal);
    case "fill_zones": {
      runAction("pcbnew.ZoneFiller.zoneFillAll");
      await sleep(800, signal);
      await waitFor(() => readBoardStatus()?.zones.every((z) => z.filled) || null, 60_000, signal, "the zones to fill").catch(() => null);
      return { status: "done", zones: boardStatus() };
    }
    case "update_pcb_from_schematic": {
      const before = readBoardStatus()?.footprints.length ?? 0;
      await runDialog("common.Control.updatePcbFromSchematic", "Update PCB", signal, 3000);
      const after = boardStatus();
      return {
        status: "done",
        footprintsBefore: before,
        board: after,
        note: "New footprints are placed in a cluster; move them onto the board (get_overview shows positions). Ratsnest connections now follow the schematic.",
      };
    }
    case "annotate":
      await runDialog("eeschema.EditorControl.annotate", "Annotate", signal, 2000);
      return { status: "done", note: "Unnumbered references (R?, C?, …) were numbered. Call get_overview to see them." };
  }
}
