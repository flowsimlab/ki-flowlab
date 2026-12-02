# Ki-Flow

**An alternative for electronic design: KiCad with a twist, running in your browser.**

Ki-Flow is built by [FlowSimLab](https://github.com/flowsimlab). It is based on
[KiCad](https://www.kicad.org), the open-source electronics design suite, compiled
to WebAssembly using the open-source
[pcbjam](https://github.com/emergence-engineering/pcbjam) port.

> Ki-Flow is **not** an official KiCad product and is not affiliated with or
> endorsed by the KiCad project. "KiCad" is used here only to describe what
> Ki-Flow is built on.

## What's in it

The full KiCad editor suite, compiled to run in a browser tab:

- PCB editor and footprint editor
- Schematic editor and symbol editor
- PCB calculator, drawing-sheet editor and Gerber viewer

## Building

Builds run automatically on every push to `main` (see
`.github/workflows/build.yml`) on a large Ubicloud runner, and can also be started
by hand from the **Actions** tab ("Build Ki-Flow", **Run workflow**). Each run
uploads the compiled files as the `ki-flow-wasm` artifact and lists their sizes in
the run summary.

To build locally you need Docker with roughly 32 GB of memory available:

```sh
git submodule update --init --recursive
./docker/build.sh all
```

The upstream project's original README, with more build detail, is kept in
[`README.pcbjam.md`](README.pcbjam.md).

## License

GNU General Public License v3.0 or later. See [`LICENSE`](LICENSE). This
repository contains code from KiCad, wxWidgets and pcbjam under their respective
licenses; see `LICENSE` and the submodules for details.

Imported from emergence-engineering/pcbjam at commit `9a0824841628`.
