# jpFun

A zero-dependency TypeScript engine that compiles a functional numbered-notation (Jianpu) DSL into SVG, Canvas, and layout-independent playback plans.

[Documentation](https://madderscientist.github.io/jpFun/docs/) · [Playground](https://madderscientist.github.io/jpFun/playground) · [Grammar Reference](grammar.md)

## Installation

```sh
npm install jpfun
```

The npm package is ESM-only and supports Node.js 18+ and modern browsers.

Or load via CDN (`globalThis.jpfun`):

```html
<script src="https://unpkg.com/jpfun"></script>
```

This loads `dist/jpfun.min.js` and exposes the public APIs as `globalThis.jpfun`. Pin a version in production, for example `https://unpkg.com/jpfun@2.1.0`.

Conversion scripts are distributed separately by `@jpfun/convert`.

## Quick Start

```ts
import {
  compilePlayback,
  compileScore,
  renderLayoutPagesToSvg,
} from "jpfun";

const source = `
  @1(C4) @tempo(96)
  1/ 2/ 3 4 | 5 -
`;

// Compile source, retaining diagnostics and intermediate results
const compiled = compileScore(source);

// Render to SVG strings (one per page)
const svgPages = renderLayoutPagesToSvg(compiled.layout);

// Generate timed events and score mappings; this does not play audio
const playback = compilePlayback(compiled.lowering);

// Collect diagnostics from both score compilation and playback planning
const diagnostics = [...compiled.layout.diagnostics, ...playback.diagnostics];
```

For playback or MIDI export without typesetting:

```ts
import { compilePlayback, lowerScore } from "jpfun";

const { lowering, diagnostics } = lowerScore(source);
const playback = compilePlayback(lowering);
```

`lowerScore` accepts `functions` and `variables` and returns the same intermediate results as `compileScore`, without `layout`. If you already compiled a layout, reuse `compiled.lowering` as above.

Check returned `diagnostics` for recoverable problems. When a diagnostic stops compilation, `compileScore`, `lowerScore`, and `compilePlayback` throw a `CompilationError`. Its `cause` is the original `Diagnostic`. The read-only `error.diagnostics` array lists the diagnostics collected by that call, ending with `error.cause`. The host handles audio/MIDI devices, real-time scheduling, and MIDI byte encoding.

For Canvas, create and size one canvas per layout page; see the [rendering example](https://madderscientist.github.io/jpFun/docs/developer/use/#渲染结果). The default text measurer estimates widths; `CanvasTextMeasurer` measures browser font widths for both SVG and Canvas layout.

Node.js TypeScript consumers must include `"DOM"` in `compilerOptions.lib` (for example, `["ES2022", "DOM"]`) because the public Canvas declarations use `CanvasRenderingContext2D`. This only supplies types; it does not add browser APIs at runtime.

## Core APIs

Import public APIs directly from `jpfun`, including built-in function nodes, `GrammarParser`, `ParserContext`, `LoweringContext`, parser utilities, layout helpers, playback events, painters, and symbol definitions.

### Custom Symbols (`SymbolNode.with`)

`@symbol` (`$name`) looks names up in the table of the `SymbolNode` class passed in `functions`. Derive a class with your own table to add instrument-specific symbols or override built-ins:

```ts
import { compileScore, defaultFunctions, symbols, SymbolNode, type SymbolDefinition } from "jpfun";

const dieyin: SymbolDefinition = {
  name: "dizi.dy",
  description: "Dieyin ornament",
  text: { content: "又", fontFamily: "serif" },
  emitPlayback: emitter => emitter.affectFollowing(symbols.ornament({ body: [1, 0] })),
};

const functions = [
  ...defaultFunctions.filter(fn => fn !== SymbolNode),
  SymbolNode.with([...symbols.core, dieyin]),
];
compileScore("1 ^ $dizi.dy", { functions });
```

`SymbolNode.with(definitions)` builds the table from exactly `definitions`: names are case-insensitive, later definitions override earlier ones with the same name (including built-ins), and patterns with the `g` or `y` flag are rejected. Tables are frozen null-prototype objects keyed by lowercase name and belong to their class, so compilations with different function lists never affect each other; the table references the given definitions, which must not be mutated afterwards. `SymbolNode.table` is the built-in table, and `symbols.core` is the read-only list of built-in definitions.

### Note Transformations & Editor Analysis

- `transformNotes(score, operation, ranges?, relower?)`: Returns `{ span, text }[]` edits for `"to-absolute"`, `"to-relative"`, `"semitone-up"`, or `"semitone-down"`. Pass the result of `lowerScore` or `compileScore` and apply edits in one editor transaction or from right to left. Semitone shifts on numbered notes with `note.carry` enabled need `relower(source) => LoweringResult` to re-lower candidates and pin accidentals so other pitches stay unchanged.
- `parseGrammar(source, { functions? }?)` returns a `Grammar` you can pass to `analyzeScoreSyntax`, `lowerScore`, and `compileScore`. Parse again when the source or function registry changes.
- `analyzeScoreSyntax(input)` accepts source text or a `Grammar`. It returns tokens and explicit calls, including incomplete calls and calls in unselected branches, for editor highlighting and completion.
- Override `Diagnostic.format(code, message, params)` before parsing to localize messages. Each diagnostic is formatted once, when created.

### MIDI & MusicXML Import

Install the optional converter package with `npm install @jpfun/convert`:

```ts
import { midiJsonToJpFun } from "@jpfun/convert/midi";
import { musicXmlToJpFun } from "@jpfun/convert/musicxml";

const fromMidi = midiJsonToJpFun(parsedMidiJson, { pitchMode: "absolute", alignRate: 4, barsPerLine: 0 });
const { script, diagnostics } = musicXmlToJpFun(xmlDocument.documentElement, { pitchMode: "absolute", barsPerLine: 4 });
```

MIDI import expects [midi.js](https://madderscientist.github.io/noteDigger/lib/midi.js)-compatible JSON, not MIDI bytes. MusicXML import expects a parsed DOM root: provide a DOM implementation in Node.js and decompress `.mxl` first. Conversion can be lossy; inspect MusicXML diagnostics, and do not treat an empty array as a lossless guarantee.

See the [Developer Documentation](https://madderscientist.github.io/jpFun/docs/developer/use/) for full option and diagnostic details.

## License

[Apache-2.0](https://github.com/madderscientist/jpFun/blob/main/LICENSE), except the `$turn` / `$iturn` / `$coda` glyphs derived from [Bravura](https://github.com/steinbergmedia/bravura), licensed under [SIL OFL 1.1](https://github.com/madderscientist/jpFun/blob/main/Bravura-LICENSE.txt). Include `Bravura-LICENSE.txt` when redistributing these glyphs or bundles containing them.
