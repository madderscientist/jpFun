import { DEFAULT_TONALITY, MERGE_KEY_TONALITY, sizeOf, TemporalNodeBase, type TimeState } from "../temporal.js";
import { type ASTFunctionClass, type FunctionDef, ASTFunctionNode, type ASTNodeBase, type FunctionArgs, type LengthValue, type ParserContext, type SourceSpan } from "../ASTtypes.js";
import { ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import { parseNoteName } from "../note/noteName.js";
import { quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import { acc2Offset, FLAT_NOTE_NAMES, NoteNameMap, SHARP_NOTE_NAMES, wrapPitchClass } from "../../parser/parse-utils/note-utils.js";
import { paintAccidental, placeAccidentals, type PlacedAccidental } from "../note/accidentals.js";
import type { LayoutHost, LayoutPrepareContext } from "../../layout/types.js";
import type { Painter, TextStyle } from "../../render/types.js";

/**
 * 把宽松的调性写法收敛成 tonality2Midi 认得的 [音名][最多一个 #b][绝对八度]
 *
 * 彻底读不懂返回 null
 * `C###` 这种超过一个变音记号的写法按实际音高换字母（→ D#4），落在黑键上则跟随原来的升降方向拼写
 */
function normalizeTonality(tonality: string): string | null {
    const normalizedInput = tonality.replace(/^[a-g]/, letter => letter.toUpperCase());
    const parsed = parseNoteName(normalizedInput, 0, normalizedInput.length, false);
    if (!parsed || parsed.next !== normalizedInput.length) return null;
    const pitchClass = NoteNameMap[parsed.name];
    if (pitchClass === undefined) return null;

    const offset = acc2Offset(parsed.acc ?? "", false);
    const octave = parsed.absOctave ? parsed.octave ?? 4 : 4 + (parsed.octave ?? 0);
    const midi = (octave + 1) * 12 + pitchClass + offset;
    if (!Number.isSafeInteger(midi)) return null;
    const spelling = (offset < 0 ? FLAT_NOTE_NAMES : SHARP_NOTE_NAMES)[wrapPitchClass(midi)];
    return spelling + (Math.floor(midi / 12) - 1);
}

export class KeyNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["key", "1"],
        description: "设置时间线上的 1= 调性基准",
        details: `\
~~~jpfun
1 ^ @key(F#3)
~~~
调性沿时间线影响后续数字音名。谱面记号显示音名与升降号，省略八度；通常用 \`^\` 叠在音符上方。`,
        args: [
            {
                name: "tonality",
                description: "`1=` 的音高基准，如 `C4`、`F#3`",
                type: "string" as const,
                default: null,
            },
            {
                name: "size",
                description: "调性记号字号，设为 0 时隐藏记号，调性仍生效",
                type: "length" as const,
                default: { px: 0, em: 1 },
            },
        ],
    };

    tonality: string;
    size: number;
    readonly font: string;
    /** 只用于绘制：音名与升降号，八度不上谱 */
    readonly displayName: string;
    readonly displayAcc: string;

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        const [tonality, size] = this.getArgValue(args, ctx) as [string, LengthValue];
        this.font = ctx.variables.numberfont;
        this.size = this.positiveLength(ctx, size, "size", true);

        const normalized = normalizeTonality(tonality);
        this.tonality = normalized ?? DEFAULT_TONALITY;
        if (normalized !== tonality && normalized !== `${tonality}4`) {
            if (ctx.variables.strict) throw new ErrorDiagnostic(
                "E_KEY_TONALITY",
                '@key 无法解析调性 "{tonality}"',
                sourceSpan,
                { tonality },
            );
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_KEY_TONALITY",
                '@key 的调性 "{input}" 不是规范写法，已自动切换到 {tonality}',
                sourceSpan,
                { input: tonality, tonality: this.tonality },
            ));
        }
        // 归一化保证了格式是 [音名][最多一个 #b][八度]
        this.displayName = this.tonality[0];
        this.displayAcc = this.tonality[1] === "#" || this.tonality[1] === "b" ? this.tonality[1] : "";
    }

    override loweringEnter() {
        return [new KeyTemporalNode(this)];
    }

    override toString() {
        return `@1(${quoteSourceString(this.tonality)}, size=${this.size}px)`;
    }
}

KeyNode satisfies ASTFunctionClass;

const PREFIX = "1=";

interface KeyLayout {
    style: TextStyle;
    accidentals: PlacedAccidental[];
    nameX: number;
    textBaselineY: number;
}

class KeyTemporalNode extends TemporalNodeBase {
    override mergeKey = MERGE_KEY_TONALITY;
    constructor(override ast: KeyNode) { super(); }

    override get visual() { return this.ast.size > 0; }

    override onTimeState(state: TimeState) {
        state.keySignature = this.ast.tonality;
        state.accidentals.clear();
    }

    override prepareLayout(host: LayoutHost<KeyLayout>, context: LayoutPrepareContext) {
        const size = sizeOf(this);
        const style = Object.freeze({ fontSize: size, fontFamily: this.ast.font, fill: "#000" });
        const { box } = host;
        const prefix = context.textMeasurer.measureText(PREFIX, style);
        const name = context.textMeasurer.measureText(this.ast.displayName, style);

        const { placed, right, top } = placeAccidentals(
            this.ast.displayAcc, size, prefix.w, prefix.baseline,
        );

        // 升降号抬高后可能高过文字，整块下移把它装回盒子里
        const shift = -top;
        for (const p of placed) p.y += shift;

        host.data = { style, accidentals: placed, nameX: right, textBaselineY: shift + prefix.baseline };
        box.w = right + name.w;
        box.h = shift + Math.max(prefix.h, name.h);
        // 与 @text 同规则：对齐点在第一个字符的中心
        box.anchor = context.textMeasurer.measureText(PREFIX[0], style).w / 2;
        box.visualAxis = box.h / 2;
    }

    override paint({ box, data }: LayoutHost<KeyLayout>, painter: Painter) {
        const { style } = data;
        painter.drawText(PREFIX, box.x, box.y + data.textBaselineY, style);
        for (const placed of data.accidentals) paintAccidental(painter, placed, box, "#000");
        painter.drawText(this.ast.displayName, box.x + data.nameX, box.y + data.textBaselineY, style);
    }
}
