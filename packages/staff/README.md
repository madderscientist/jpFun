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

- Staves: every column-level voice with notes or rests gets its own staff, in treble or bass clef by its average pitch. Grace notes belong to the staff of their host. Staves start after the voice names, at the systemic line when there is one.
- Hosts: notes, rests, dashes, barlines, key and time changes, chords, grace notes and arpeggios are drawn by one staff painter. A chord's notes merge into the grace notes, arpeggio or chord it stacks, so `1 ^ @grace(2, 3)` is one chord with a grace note. Each box's visual axis is the middle staff line, so lyrics, boxes, dynamics, voltas and other jianpu attachments stay in place against the staff.
- Pitch: numbered notes are spelled from the key, letter notes keep their letter, and keys beyond seven sharps or flats switch to the enharmonic key. Accidentals follow staff rules: they are relative to the key signature printed on the staff, last until the barline or a printed key change, and ties carry them.
- Rhythm: underlines and dots give the written value; their jianpu decorations are not drawn on staves. Dashes merge into longer or dotted notes within the same tuplet, and notes crossing a barline, time change or line break are split and tied. Tuplets keep their written values. Whole-measure and multi-measure rests are engraved as such.
- Relations: jianpu beam groups become staff beams; ties between adjacent equal pitches stay ties, and the rest become slurs. Relations whose ends are not on one staff keep their jianpu drawing.
- System: staff lines with clef and key signature at each line start, before the first column with content on the staves; the time signature is written there at the start and when it changes. The header is drawn as written, and its key and time start the staves. The `@voices` bracket and brace are kept: the factory declares each staff's extent, so the systemic line runs through the outer staff lines, the bracket's inner corner sits at 45° from the staff corner, and the brace spans the staves exactly.

Not yet supported:

- Several voices on one staff: `{a}&{b}` becomes separate staves.
- Barlines spanning staves.
- Courtesy signatures.
- Key and time changes outside staff voices take effect from the next line start.
- Voices entering mid-line share the clef, key and time signature drawn at the line start.
- Slurs spanning three or more lines are drawn only at both ends.
- Ties and beams that do not connect notes.
- A chord stacking several grace groups, arpeggios or nested chords: only the first is drawn.
- Spacing reserved by single chord members, such as the padding of `@box(1, padding=30px) ^ 3`: members are engraved into the chord's ink.

## License

[Apache-2.0](https://github.com/madderscientist/jpFun/blob/main/LICENSE). Glyph outlines are extracted from [Bravura](https://github.com/steinbergmedia/bravura) 1.482 under the SIL Open Font License 1.1, see [Bravura-LICENSE.txt](https://github.com/madderscientist/jpFun/blob/main/Bravura-LICENSE.txt). Run `pnpm build:glyphs` to regenerate `src/bravura.ts`.
