import { WarningDiagnostic } from "../../diagnostic.js";
import { TemporalNodeBase, type TimeState } from "../temporal.js";
import { type ASTFunctionClass, type FunctionDef, ASTFunctionNode, type ASTNodeBase, type FunctionArgs, type LengthValue, type ParserContext, type SourceSpan } from "../ASTtypes.js";
import type { LayoutBox, LayoutPrepareContext } from "../../layout/types.js";
import type { PlaybackEmitter } from "../../playback/types.js";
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
                description: "速度记号字号",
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
        if (!(bpm > 0)) ctx.diagnostics.push(new WarningDiagnostic(
            "W_TEMPO_INVALID", "@tempo 的 bpm 必须是正数（当前为 {bpm}），播放时将保持原速度",
            sourceSpan, { bpm }
        ));
        this.bpm = bpm;
        this.size = this.positiveLength(ctx, size);
        this.font = ctx.variables.font;
    }

    override loweringEnter() {
        return [new TempoTemporalNode(this)];
    }

    override toString() { return `@tempo(${this.bpm}, size=${this.size}px)`; }
}

TempoNode satisfies ASTFunctionClass;

class TempoTemporalNode extends TemporalNodeBase {
    declare ast: TempoNode;
    declare box: LayoutBox;

    /** 字号和 bpm 在解析时已经固化，字形、文本、样式随之不再变 */
    private readonly bpm?: number;
    private readonly glyph: PreparedQuarterNote;
    private readonly text: string;
    private readonly style: TextStyle;

    private glyphY = 0;
    private textX = 0;
    private textBaselineY = 0;

    constructor(ast: TempoNode) {
        super();
        this.ast = ast;
        this.glyph = prepareQuarterNote(ast.size);
        this.text = `= ${ast.bpm}`;
        this.style = { fontSize: ast.size, fontFamily: ast.font, fill: "#000" };
        // 非法值不入时间状态，也不告知播放系统，效果是保持上一个速度
        if (Number.isFinite(ast.bpm) && ast.bpm > 0) this.bpm = ast.bpm;
        this.initLayoutBox();
    }

    override onTimeState(state: TimeState) {
        if (this.bpm !== undefined) state.bpm = this.bpm;
    }

    override emitPlayback(emitter: PlaybackEmitter) {
        const bpm = this.bpm;
        if (bpm !== undefined) emitter.control(emitter.start, state => { state.bpm = bpm; });
    }

    override prepareLayout(context: LayoutPrepareContext) {
        const glyph = this.glyph;
        const metrics = context.textMeasurer.measureText(this.text, this.style);

        // 符头底端坐在文字基线上；符干比文字高时整块文字下移
        const textTop = Math.max(0, glyph.h - metrics.baseline);
        this.textX = glyph.w + this.ast.size * 0.26;
        this.textBaselineY = textTop + metrics.baseline;
        this.glyphY = this.textBaselineY - glyph.h;

        this.box.w = this.textX + metrics.w;
        this.box.h = textTop + metrics.h;
        this.box.anchor = glyph.stemCenterX;
        // Tempo 与同轨文字按等号所在的文字行对齐；符干只向上扩展占用，不参与对齐轴。
        this.box.visualAxis = textTop + metrics.h / 2;
    }

    override paint(painter: Painter) {
        painter.drawPath(
            this.glyph.commands,
            { fill: "#000" },
            {
                x: this.box.x,
                y: this.box.y + this.glyphY,
                scaleX: this.glyph.scale,
                scaleY: this.glyph.scale,
            },
        );
        painter.drawText(
            this.text,
            this.box.x + this.textX,
            this.box.y + this.textBaselineY,
            this.style,
        );
    }
}
