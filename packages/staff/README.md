# @jpfun/staff

Staff notation for jpFun scores. ESM-only, for Node.js 18+ and modern browsers.

```sh
npm install jpfun @jpfun/staff
```

```ts
import { compileScore, renderLayoutPagesToSvg } from "jpfun";
import { staff } from "@jpfun/staff";

const { layout } = compileScore(source, { notation: staff });
const pages = renderLayoutPagesToSvg(layout);
```

`staff` is a `NotationFactory`: pass it as `notation` to `compileScore` or `layoutDocument`. It only changes how the score is drawn. The lowering is never modified, so one lowering can be laid out both as jianpu and as staff, and `compilePlayback(lowering)` is unchanged.

## How It Works

- Staves: every `@voices` member and every other column-level voice with notes or rests gets its own staff, while `@stack` and `{a}&{b}` branches are drawn on their host voice's staff and share its row, so their notes never overlap from column to column. A `@voices` block inside a voice goes below the voice's staff instead of centering on it whenever that staff is drawn on the line. The clef is treble or bass by the average pitch of all voices on the staff. Grace notes, including voices inside them, belong to the staff of their host. A column-level voice without notes or rests, such as a branch holding only text or a key change, keeps its own row and is drawn as jianpu; a branch with notes under such a host gets a staff of its own. Staves start after the voice names, at the systemic line when there is one.
- Voices: voices on one staff share one barline per column, merging their repeat signs, and one multi-measure rest when they rest together. While voices sound together, the one overlapping an earlier voice is the lower voice with stems down and the other the upper voice with stems up, so a voice can be lower against one voice and upper against another; a beam breaks where its voice switches side. Each voice checks its accidentals against the notes before the column, not against a voice sounding with it. Rests move up or down out of the other voice's way, onto a ledger line for whole and half rests outside the staff. A lower chord within a second of the upper chord starting with it moves right of the upper noteheads, lining up both stems when each chord has a single column of noteheads, and the upper chord's dots move past it into the same column, taking spaces the lower chord's dots leave free; the lower chord's accidentals go left of the upper chord. Ties and slurs follow the voice of either end. Lyrics of voices on one staff go below the whole staff, one voice after another.
- Hosts: notes, rests, dashes, barlines, key and time changes, chords, grace notes and arpeggios are drawn by one staff painter. A chord's notes merge into the grace notes, arpeggio or chord it stacks, so `1 ^ @grace(2, 3)` is one chord with a grace note. Each box's visual axis is the middle staff line, so lyrics, boxes, dynamics, voltas and other jianpu attachments stay in place against the staff.
- Pitch: numbered notes are spelled from the key, letter notes keep their letter, and keys beyond seven sharps or flats switch to the enharmonic key. Accidentals follow staff rules: they are relative to the key signature printed on the staff, last until the barline or a printed key change, and ties carry them.
- Rhythm: underlines and dots give the written value; their jianpu decorations are not drawn on staves. Dashes merge into longer or dotted notes within the same tuplet, and notes crossing a barline, time change or line break are split and tied. Tuplets keep their written values. Whole-measure and multi-measure rests are engraved as such.
- Relations: jianpu beam groups become staff beams; ties between adjacent equal pitches stay ties, and the rest become slurs. Relations whose ends are not on one staff, and ties with a segment that connects no notes, such as a segment to a rest, keep their whole jianpu drawing.
- System: staff lines with clef and key signature at each line start, before the first column with content on the staves and outside any box around it; the time signature is written there at the start and when it changes. Key and time changes written before that point, on a staff or on a voice enclosing staves such as the one holding `@voices`, merge into it and are neither drawn again nor spaced. The header is drawn as written, and its key and time start the staves. The `@voices` bracket and brace are kept: the factory declares each staff's extent, so the systemic line runs through the outer staff lines, the bracket's inner corner sits at 45° from the staff corner, and the brace spans the staves exactly.

Not yet supported:

- More than two voices sounding together on one staff: the first voice goes up and all the others go down.
- Unisons in two voices are not merged into one notehead, and accidentals are not shared between voices.
- Text bodies in a voice drawn on another voice's staff may overlap that staff's notes.
- Barlines spanning staves.
- Courtesy signatures.
- Key and time changes outside staff voices written mid-line take effect from the next line start.
- Shifting voice names or the `@voices` bracket with `@adjust` moves only them; the staves keep their laid-out start.
- Spacing is one-dimensional, so a long lyric under the first note of a line is not tucked under the clef and signatures; the line start makes room for both.
- Voices entering mid-line share the clef, key and time signature drawn at the line start.
- Beams that do not connect notes.
- Layout of single chord members, such as the padding or width of `@box(1, padding=30px) ^ 3` and the shift of `@adjust(1, dx=20px) ^ 3`: members are engraved into the chord's ink and are only anchors on it, so they reserve no spacing, a box around one member frames its notehead, and a shift moves the anchor but not the ink.

## Staff Over Jianpu

`staffOverJianpu` keeps the jianpu and adds a staff above each part, so both notations can be read side by side:

```ts
import { staffOverJianpu } from "@jpfun/staff";

const { layout } = compileScore(source, { notation: staffOverJianpu });
```

- On systems with a staff, the main voice name moves to the middle staff line. Each staff is one notation attachment. Main noteheads sit over their jianpu numbers, and a multi-measure rest is centered over the jianpu one. Grace groups move outward as needed to clear the chord and each other. Where the staff ink is wider than the jianpu, as with chords carrying several accidentals, the attachment widens the column.
- On each line, a part's staff goes above its topmost voice row. Layers stack outward from the jianpu: first the jianpu attachments that read only the part's voices, such as boxes, tuplet brackets, ties, slurs, octave lines and dynamics; then the staff, with every piece of ink at least 1.5 staff spaces above the jianpu right under it, including its own ties and slurs; then attachments that read the whole line, such as voltas and bar numbers. The vertical solver makes room for each layer.
- Beams, ties, slurs, line-start signatures and staff lines are engraved by the same code as `staff`. Inline text in its own column also appears on the middle staff line, aligned with the jianpu text below. Line-start signatures go before the first column with notes, rests, barlines or inline text.
- Each `@dyn` hairpin also appears below the staff, or above it with `side=up`. Each segment shares its horizontal span and opening with the jianpu and clears the staff notation in that span.
- The factory declares each staff's extent, so the systemic line, the `@voices` bracket and the brace run from the first part's staff to the last part's jianpu row.

## Glyphs

Music symbols are drawn as filled paths extracted from Bravura at build time, not as text in the font:

- Nothing to install or load. SMuFL symbols live in the Unicode Private Use Area and have no fallback font, so a missing or still-loading font would draw boxes or nothing. Paths look the same in SVG, Canvas and any other `Painter`, exported SVG is self-contained, and layout stays synchronous instead of waiting for a web font.
- Layout needs the real ink. Collisions are resolved from glyph bounding boxes and SMuFL anchors, which `TextMeasurer` does not provide. Outlines and metadata come from the same Bravura version, so what is drawn is exactly what was measured.
- One graphics model. Noteheads, stems, ledger lines, beams and ties are all paths in staff spaces, and glyphs can be transformed freely; the arpeggio wiggles are turned upright, which `drawText` cannot do.
- Only the glyphs in use are shipped, far smaller than the whole font.

The cost: every glyph is written out as a full path, so SVG output is larger than text would be, and switching to another SMuFL font or adding a glyph means editing the `GLYPHS` table in `scripts/build-glyphs.mjs` and running `pnpm build:glyphs` to regenerate `src/bravura.ts`.

## License

[Apache-2.0](https://github.com/madderscientist/jpFun/blob/main/LICENSE). Glyph outlines are extracted from [Bravura](https://github.com/steinbergmedia/bravura) 1.482 under the SIL Open Font License 1.1, see [Bravura-LICENSE.txt](https://github.com/madderscientist/jpFun/blob/main/Bravura-LICENSE.txt).
