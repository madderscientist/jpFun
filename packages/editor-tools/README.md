# @jpfun/editor-tools

Host-independent editor utilities for jpFun. ESM-only, for Node.js 18+ and modern browsers. There is no runtime dependency on DOM globals, CodeMirror, VS Code, storage, or a MIDI library.

```sh
npm install jpfun @jpfun/editor-tools
```

For Node.js or VS Code extension projects, include DOM types in your TypeScript configuration because the core declarations reference `CanvasRenderingContext2D`:

```json
{
	"compilerOptions": {
		"lib": ["ES2022", "DOM"]
	}
}
```

Keep your existing ECMAScript library target if different. This only supplies type declarations; it does not add browser APIs at runtime or require `skipLibCheck`.

## Language Utilities

```ts
import { analyzeScoreSyntax, compileScore, parseGrammar } from "jpfun";
import { functionDoc, functionNodeAt, parameterDocAt } from "@jpfun/editor-tools/language";

const source = "@br(2em)";
const grammar = parseGrammar(source);
const { syntax } = analyzeScoreSyntax(grammar);
const parameter = parameterDocAt(source, syntax, 4);
const compiled = compileScore(grammar);
const node = functionNodeAt(compiled.ast, 1);
const markdown = node?.def ? functionDoc(node.def) : undefined;
```

- `functionDefinitions`: built-in function definitions indexed by lowercase name, including aliases.
- `functionDefinitionsAt(source, syntax, pos)` adds callable user functions and score variables visible at the given offset.
- `functionDoc` / `argumentDoc`: Markdown documentation without HTML or editor objects.
- `argumentAt(syntax, pos)` finds the enclosing call, argument index and type, even inside a score block. Use `syntax.contextAt(pos)` for the innermost block or argument.
- `isScoreBlock(syntax, start, end)` checks whether the range covers exactly one complete score block.
- `parameterDocAt`: returns `{ pos, doc }` or `null`; optionally accepts a custom function-definition map.
- `functionNodeAt`: finds the innermost documented function in a compiled AST.
- `completionsAt`: returns a UTF-16 replacement range, function/symbol/parameter/label/variable candidates, and an optional prefix validation regex. Candidates include core metadata for lazy documentation rendering; the host handles filtering, snippets, and acceptance.
- `parameterCompletionEdit`: returns a core `SourceEdit` for accepting a parameter name, preserving an existing `=` and value. Recompute it against the current document when accepting cached suggestions.
- `labelJumpAt`: resolves a reference to its target's source span, falling back to the declaration when no current AST is available.
- `labelSymbolAt`: returns the label name, declaration name span, and reference name spans for definition/reference providers and renaming. Repeated declarations with the same name remain separate groups; returned name spans exclude `@`.

## Source And Score Navigation

```ts
import { createPreviewNavigationMap, sourceTargetAt, previewHitAt } from "@jpfun/editor-tools/navigation";

const navigation = createPreviewNavigationMap(compiled);
const target = sourceTargetAt(navigation, offset);
const hit = previewHitAt(navigation, scoreX, scoreY, tolerance);
```

`playbackTimeAt` maps score coordinates to a score-time onset; `playbackRegionAt` maps score time to a cursor rectangle. Coordinates are layout coordinates, not browser client coordinates. The host handles zoom, scrolling, selections, and drawing.

## Editing a Selection

```ts
import { applySourceEditsToText, createScoreEditor, shiftOctave } from "@jpfun/editor-tools/edit";

const score = createScoreEditor("1 2/ 3 4");
const range = { start: 2, end: 6 };
const selection = score.select({ ranges: [range] });
const change = score.edit(edit => {
	for (const note of selection.notes()) shiftOctave(edit, note, 1);
});
const next = applySourceEditsToText(score.source, change.edits); // 1 2'/ 3' 4
const mapped = change.mapSpan(range); // { start: 2, end: 8 }
```

- `createScoreEditor(source, { syntax, compiled, index })` computes missing data on demand. Reuse results from the same document version and function registry. Pass `index` with the `compiled` result that produced it.
- `score.select` accepts UTF-16 `ranges` (overlap by default, or `match: "contained"`), visual `items`, or edit `targets`. Use `score.notes()` for the whole document. Each written note groups all its expanded `instances`.
- Combine operations in one `score.edit`. Use `edit.call(note).setArg("color", "#c33")` to update the same draft and `setRhythm(edit, selection.targets(), { div: 2 })` to change shared rhythm layers.
- `edit.insert`, `edit.replace`, `edit.remove` and `edit.add(edits)` use original offsets. Conflicting replacements raise `E_EDIT_CONFLICT`. Apply edits together and call `createScoreEditor(next)` for the next change.

## Visual Score Editing

```ts
import {
	applyRelationCommand,
	applyScoreEditAction,
	applySourceEditsToText,
	createScoreEditor,
} from "@jpfun/editor-tools/edit";

const source = "H.signature: 1=C 4/4\n1/ 2/";
const score = createScoreEditor(source);
const inserted = applyScoreEditAction(score, null, {
	type: "insert-note",
	slot: score.index.defaultInsertSlot,
	pitch: "3",
	rhythm: { div: 1, dot: 0 },
});
const nextSource = applySourceEditsToText(source, inserted.edits);
```

- `createScoreEditIndex`: indexes editable stream targets (`note`, `dash`, `bar`, `meter`, `key`, `tempo`, `rest`), visible relation targets (`tie`, `gliss`, `tuplet`, `dyn`, `ottava`, `volta`, `beam`, `tempocurve`), and the default insertion slot with active meter/measure progress.
- `editTargetAt` / `editHitAt` / `adjacentEditTarget` / `insertSlotAfter`: resolve targets or insertion slots from source spans or layout coordinates.
- `applyScoreEditAction`: computes `SourceEdit[]` and the next selection/insertion anchor for note pitch/accidental/octave/rhythm/symbol/grace changes, step note insertion (with optional full-measure auto-barline), barline/meter/key/tempo edits, barline reflow, line-break reflow (`reflow-lines`), and deletion (with orphan `@label` cleanup).
- `reflowLineBreaks` pulls compatible systems onto a unified timeline, normalizes unlabeled `@tie` / `@beam` calls with conflict-free explicit `@label`s, and re-breaks lines by natural page width or a fixed `barsPerLine`, optionally scoped to selection `ranges`. Use `preserveCalls: true` to keep explicit voice and line-break calls. The default formatter converts voices into `V{}:` / `V[]:` / `V|:` / `N:` / `L:` sugar. Widths are measured with the same `compileScore` options as the preview (such as `textMeasurer` and `notation`). The `reflow-lines` action takes them too.
- `applyRelationCommand` creates `@tie`, `@gliss`, `@beam`, `@dyn`, `@ottava`, `@volta`, or `@tempoCurve` on its own line after the system containing the last endpoint in source order. It reuses labels and resolves name conflicts. `@tie` connects targets in the supplied order, `@beam` uses score order, and two-endpoint commands take the first and last eligible targets. `@tuplet` wraps the selected range directly.
- `functionFields(def, source?, call?)` returns editable fields for a new or existing call. Each field carries its parameter definition and jpFun argument source in `value`. Use `undefined` to omit a field. `formatFunctionCall(def, fields, source?, call?)` produces the call text, preserving the original formatting for value-only edits.
- `FunctionDraft` keeps a source snapshot, typed fields and picked endpoints together. Pass a new `{ def }` or the result of `functionSite(context, target)`. Use `fieldType` to select a control, `fieldInput` and `setFieldInput` for scalar values, and `draft.toggle(target)` for labels. `draft.build()` returns the call text, its offset in the edited source (`callStart`), source edits and selection. The host owns the controls and the undo transaction.
- Use `draft.prepareContent(selection)` to wrap a selection or start with empty slots. Read and write individual slots with `draft.content(field)` and `draft.setContent(field, source)`. For variadic content, `draft.setContentCount(n)` resizes `draft.layers` and `draft.removeLayer(index)` removes a specific layer and adjusts voice connections.
- Empty voices use `@voice({})` and empty layers use `""`. Pass `{ functions: editorFunctions }` to `compileScore` to give empty string placeholders the dimensions and alignment of the digit 0 without adding duration.
- `createScoreStructure(context)` maps nested score objects and slots to source spans and layout regions. Use `scoreObjectAt` for hit testing, `objectPath` for parent navigation, `continuousSelection` for same-track ranges and `pageStartAt` for the explicit page settings shared by automatic continuation pages.
- `deleteScoreSelection(score, items)` accepts a single object or the result of `continuousSelection`. Deleting a voice's last note leaves a slot. Deleting that slot removes the voice and adjusts its group's connections. Removing the last voice removes the group.

```ts
const curve = applyRelationCommand(source, {
    kind: "tempoCurve",
    targets: score.index.streamTargets.filter(t => t.kind === "note"),
    text: "rit.",
    deltas: [-5, -20],
});
const withCurve = applySourceEditsToText(source, curve.edits);
```

The offsets are relative to the starting BPM. Supplying only `deltas` creates a playback-only curve. Omitting both `text` and `deltas` selects `"rit."`.

All utilities are also exported from the package root.

## License

[Apache-2.0](https://github.com/madderscientist/jpFun/blob/main/LICENSE).
