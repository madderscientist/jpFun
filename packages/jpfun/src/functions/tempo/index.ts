import { WarningDiagnostic } from "../../diagnostic.js";
import { MERGE_KEY_TEMPO, sizeOf, TemporalNodeBase } from "../temporal.js";
import type { PlaybackState } from "../../playback/types.js";
import { type ASTFunctionClass, type FunctionDef, ASTFunctionNode, type ASTNodeBase, type FunctionArgs, type LengthValue, type ParserContext, type SourceSpan } from "../ASTtypes.js";
import type { LayoutHost, LayoutPrepareContext } from "../../layout/types.js";
import type { Painter, TextStyle } from "../../render/types.js";
import { prepareQuarterNote, type PreparedQuarterNote } from "./glyph.js";

export class TempoNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["tempo"],
        description: "设置时间线上的速度",
        details: `\
~~~jpfun
@tempo(96)
~~~
速度从当前时间位置起生效；用 \`1 ^ @tempo(96)\` 可将记号叠在音符上方`,
        args: [
            {
                name: "bpm",
                description: "每分钟四分音符数",
                type: "number" as const,
                default: null,
            },
            {
                name: "size",
                description: "速度记号字号，设为 0 时隐藏记号，速度仍生效",
                type: "length" as const,
                default: { px: 0, em: 1 },
            },
        ],
    };

    bpm: number;
    size: number;
    readonly font: string;

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        const [bpm, size] = this.getArgValue(args, ctx) as [number, LengthValue];
        if (!Number.isFinite(bpm) || bpm <= 0) ctx.diagnostics.push(new WarningDiagnostic(
            "W_TEMPO_INVALID", "@tempo 的 bpm 必须是正数（当前为 {bpm}），播放时将保持原速度",
            sourceSpan, { bpm }
        ));
        this.bpm = bpm;
        this.size = this.positiveLength(ctx, size, "size", true);
        this.font = ctx.variables.font;
    }

    override loweringEnter() {
        return [new TempoTemporalNode(this)];
    }

    override toString() { return `@tempo(${this.bpm}, size=${this.size}px)`; }
}

TempoNode satisfies ASTFunctionClass;

interface TempoLayout {
    glyph: PreparedQuarterNote;
    text: string;
    style: TextStyle;
    textX: number;
    textBaselineY: number;
}

class TempoTemporalNode extends TemporalNodeBase {
    override mergeKey = MERGE_KEY_TEMPO;
    constructor(override ast: TempoNode) { super(); }

    override get visual() { return this.ast.size > 0; }

    override onPlaybackState(state: PlaybackState) {
        // 非法值不入时间状态，也不告知播放系统，效果是保持上一个速度
        const { bpm } = this.ast;
        if (Number.isFinite(bpm) && bpm > 0) state.bpm = bpm;
    }

    override prepareLayout(host: LayoutHost<TempoLayout>, context: LayoutPrepareContext) {
        const { box } = host;
        const size = sizeOf(this);
        const glyph = prepareQuarterNote(size);
        const text = `= ${this.ast.bpm}`;
        const style = Object.freeze({ fontSize: size, fontFamily: this.ast.font, fill: "#000" });
        const metrics = context.textMeasurer.measureText(text, style);

        // 符头底端坐在文字基线上；符干比文字高时整块文字下移
        const textTop = Math.max(0, glyph.h - metrics.baseline);
        const textX = glyph.w + size * 0.26;
        host.data = { glyph, text, style, textX, textBaselineY: textTop + metrics.baseline };

        box.w = textX + metrics.w;
        box.h = textTop + metrics.h;
        box.anchor = glyph.stemCenterX;
        // Tempo 与同轨文字按等号所在的文字行对齐；符干只向上扩展占用，不参与对齐轴。
        box.visualAxis = textTop + metrics.h / 2;
    }

    override paint({ box, data }: LayoutHost<TempoLayout>, painter: Painter) {
        const { glyph } = data;
        painter.drawPath(glyph.commands, { fill: "#000" }, {
            x: box.x,
            y: box.y + data.textBaselineY - glyph.h,
            scaleX: glyph.scale,
            scaleY: glyph.scale,
        });
        painter.drawText(data.text, box.x + data.textX, box.y + data.textBaselineY, data.style);
    }
}
