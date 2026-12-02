# Ki-Flow smoke test

- Build run: 46930586681
- Commit: 7644e8229652c1a34e8bbf0c713993ce95a88873
- Result: success
- Date: 2026-12-02T20:24:42Z

```
[WebServer] Cloning into '/home/runner/work/ki-flowlab/ki-flowlab/web/backend/.cache/kicad-symbols'...
[WebServer] warning: refs/tags/10.0.3 299c330ab364cfc3989d1ab6e82f1eabb9ddd915 is not a commit!
[WebServer] Cloning into '/home/runner/work/ki-flowlab/ki-flowlab/web/backend/.cache/kicad-footprints'...
[WebServer] warning: refs/tags/10.0.3 fe0ca39d34a10036f2b6ccb9749a39bc3fa7af95 is not a commit!
[WebServer] 
[WebServer] Attention:
[WebServer] Turborepo now collects completely anonymous telemetry regarding usage.
[WebServer] This information is used to shape the Turborepo roadmap and prioritize features.
[WebServer] You can learn more, including how to opt-out if you'd not like to participate in this anonymous program, by visiting the following URL:
[WebServer] https://turborepo.dev/docs/telemetry
[WebServer] 
web e2e setup: backend at http://localhost:3060 serving "demo" + origin libs — OK

Running 9 tests using 2 workers

  ✓  2 [web-chromium] › web/kiflow-screens.spec.ts:18:9 › Ki-Flow screens › eeschema renders (13.2s)
  ✓  1 [web-chromium] › web/kiflow-screens.spec.ts:18:9 › Ki-Flow screens › pcbnew renders (14.7s)
  ✓  3 [web-chromium] › web/tools-open.spec.ts:81:9 › web app — tool open paths › eeschema: opens its demo file wizard-free (6.4s)
  ✓  4 [web-chromium] › web/tools-open.spec.ts:81:9 › web app — tool open paths › pcbnew: opens its demo file wizard-free (8.5s)
  ✓  5 [web-chromium] › web/tools-open.spec.ts:81:9 › web app — tool open paths › pl_editor: opens its demo file wizard-free (4.5s)
  ✓  6 [web-chromium] › web/tools-open.spec.ts:81:9 › web app — tool open paths › calculator: boots file-less wizard-free (4.9s)
  ✓  7 [web-chromium] › web/tools-open.spec.ts:81:9 › web app — tool open paths › symbol_editor: boots file-less wizard-free (4.9s)
  ✓  8 [web-chromium] › web/tools-open.spec.ts:81:9 › web app — tool open paths › footprint_editor: boots file-less wizard-free (5.7s)
  ✓  9 [web-chromium] › web/tools-open.spec.ts:81:9 › web app — tool open paths › gerbview: boots file-less wizard-free (4.6s)

  9 passed (1.2m)
```
