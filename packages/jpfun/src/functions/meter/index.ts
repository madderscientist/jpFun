import { ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import { Fraction } from "../../fraction.js";
import type { LayoutHost, LayoutPrepareContext } from "../../layout/types.js";
import { MERGE_KEY_ANCHOR, TemporalNodeBase, type TimeState } from "../temporal.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringResult } from "../../lowering/types.js";
import type { Painter, TextStyle } from "../../render/types.js";
import type { PlaybackEmitter } from "../../playback/types.js";
import { paintSymbol } from "../symbol/shape.js";
import { sanbanBounds, sanbanShapes } from "./shape.js";
import {
    ASTFunctionNode,
    type ASTFunctionClass, type FunctionDef,
    type ASTNodeBase,
    type FunctionArgs,
    type LengthValue,
    type ParserContext,
    type SourceSpan,
} from "../ASTtypes.js";

// 同一执行位置只关闭一次旧小节，保留最终拍号和最后源码边界
const METER_CHANGE = Symbol("meter.change");
type MeterPosition = TemporalNodeBase & { [METER_CHANGE]?: { start: number; end: number; meter: MeterNode } };

export function meterChangeAt(node: TemporalNodeBase): MeterNode | undefined {
    return (node as MeterPosition)[METER_CHANGE]?.meter;
}

function recordMeasureChange(node: TemporalNodeBase, meter: MeterNode) {
    const position = node.rootHost as MeterPosition;
    const span = node.ast.sourceSpan;
    const change = position[METER_CHANGE] ??= { start: span.start, end: span.end, meter };
    change.end = span.end;
    change.meter = meter;
}

export class MeterNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["meter"],
        description: "设置拍号",
        details: `\
~~~jpfun
@meter(6, 8)
~~~
设置 \`6/8\` 拍号：每小节含六个八分音符的时值。
分子或分母为 0 时表示散板。`,
        args: [
            {
                name: "num",
                description: "拍号分子，每小节包含的单位拍数",
                type: "number" as const,
                default: null
            },
            {
                name: "den",
                description: "拍号分母，以几分音符为单位拍",
                type: "number" as const,
                default: null
            },
            {
                name: "size",
                description: "拍号字号",
                type: "length" as const,
                default: { px: 0, em: 0.7 },
            },
        ],
    };

    readonly numerator: number;
    readonly denominator: number;
    readonly measureDuration: Fraction | undefined;
    readonly size: number;
    readonly strict: boolean;
    readonly font: string;
    readonly weight: number;

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        let [num, den, size] = this.getArgValue(args, ctx) as [number, number, LengthValue];
        this.font = ctx.variables.numberfont;
        this.weight = ctx.variables.numberweight;
        if (!Number.isSafeInteger(num) || !Number.isSafeInteger(num * 4) || num < 0
            || !Number.isSafeInteger(den) || den < 0) {
            const message = `@meter 的分子和分母必须是非负整数`;
            if (ctx.variables.strict) throw new ErrorDiagnostic("E_METER_INVALID", message, span);
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_METER_INVALID",
                `${message}，已回落为 4/4`,
                span,
            ));
            num = den = 4;
        }
        this.numerator = num;
        this.denominator = den;
        // QN 以四分音符为 1；拍号不修改音符自身时值
        if (num !== 0 && den !== 0) this.measureDuration = new Fraction(num * 4, den);
        this.size = this.positiveLength(ctx, size);
        this.strict = ctx.variables.strict;
    }

    override loweringEnter(ctx: LoweringContext) {
        ctx.deferFinalize(MeterNode.loweringFinalize);
        return [new MeterTemporal(this)];
    }

    /**
     * 校验小节拍数
     * 第一小节特殊规则：只允许不满拍，但不能超拍
     */
    private static loweringFinalize(result: LoweringResult) {
        const measureStart = new Fraction();
        const measureLength = new Fraction();
        let active: MeterNode | null = null;
        let validationStarted = false;
        // 诊断范围从上一边界之后延伸到当前关闭边界
        let sourceStart = 0;

        const closeMeasure = (end: Fraction, sourceEnd: number) => {
            if (!active?.measureDuration || end.equals(measureStart)) return;
            // Fraction 运算会原地修改接收者，不能直接对时间线字段做减法
            measureLength.copyFrom(end).sub(measureStart);
            if (!measureLength.equals(active.measureDuration)
                && (validationStarted || measureLength.compare(active.measureDuration) > 0)) {
                const message = "小节时长为 {duration} QN，不满足 {num}/{den} 拍号";
                const span = { start: sourceStart, end: sourceEnd };
                const params = { duration: measureLength, num: active.numerator, den: active.denominator };
                if (active.strict) throw new ErrorDiagnostic("E_METER_MISMATCH", message, span, params);
                result.diagnostics.push(new WarningDiagnostic("W_METER_MISMATCH", message, span, params));
            }
            measureStart.copyFrom(end);
        };

        for (const column of result.columns) {
            const time = column.t;
            for (let i = 0; i < column.length; i++) {
                const change = (column[i] as MeterPosition)[METER_CHANGE];
                if (!change) continue;
                closeMeasure(time, change.start);
                active = change.meter;
                measureStart.copyFrom(time);
                sourceStart = change.end;
            }
            if (column.mergeKey === MERGE_KEY_ANCHOR) {
                const end = column[0].ast.sourceSpan.end;
                closeMeasure(time, end);
                sourceStart = end;
                validationStarted = true;
            }
        }

        if (active) {
            const span = result.columns.at(-1)?.at(-1)?.ast.sourceSpan ?? active.sourceSpan;
            closeMeasure(result.duration, span.end);
        }
    }

    override toString() {
        return `@meter(${this.numerator}, ${this.denominator})`;
    }
}

MeterNode satisfies ASTFunctionClass;

interface MeterLayout {
    numeratorBaseline: number;
    denominatorBaseline: number;
    lineY: number;
    lineHeight: number;
}

class MeterTemporal extends TemporalNodeBase {
    declare ast: MeterNode;

    private readonly style: TextStyle;

    constructor(ast: MeterNode) {
        super();
        this.ast = ast;
        this.style = {
            fontSize: ast.size,
            fontFamily: ast.font,
            fontWeight: ast.weight,
            textAlign: "center",
            fill: "#000",
        };
    }

    override onTimeState(state: TimeState) {
        state.meter = this.ast.measureDuration;
        const { measureDuration, numerator, denominator } = this.ast;
        state.timeSignature = measureDuration && { numerator, denominator };
        recordMeasureChange(this, this.ast);
    }

    override emitPlayback(emitter: PlaybackEmitter) {
        if (!this.ast.measureDuration) return;
        emitter.emit({
            kind: "time-signature",
            at: emitter.start,
            numerator: this.ast.numerator,
            denominator: this.ast.denominator,
        });
    }

    override prepareLayout(host: LayoutHost<MeterLayout>, context: LayoutPrepareContext) {
        const { box } = host;
        if (!this.ast.measureDuration) {
            box.w = this.ast.size * sanbanBounds.w / sanbanBounds.h;
            box.h = this.ast.size;
            box.anchor = box.w / 2;
            box.visualAxis = box.h / 2;
            return;
        }
        const num = context.textMeasurer.measureText(String(this.ast.numerator), this.style);
        const den = context.textMeasurer.measureText(String(this.ast.denominator), this.style);
        const gap = this.ast.size * 0.08;
        const padding = this.ast.size * 0.08;
        const lineHeight = Math.max(1, this.ast.size * 0.06);
        const lineY = num.h + gap;
        host.data = {
            numeratorBaseline: num.baseline,
            denominatorBaseline: lineY + lineHeight + gap + den.baseline,
            lineY,
            lineHeight,
        };
        box.w = Math.max(num.w, den.w) + padding * 2;
        box.h = lineY + lineHeight + gap + den.h;
        box.anchor = box.w / 2;
        // 分数线是拍号的视觉中心
        box.visualAxis = lineY + lineHeight / 2;
    }

    override paint({ box, data }: LayoutHost<MeterLayout>, painter: Painter) {
        if (!this.ast.measureDuration) {
            paintSymbol(painter, sanbanShapes, sanbanBounds, box, this.ast.size / sanbanBounds.h);
            return;
        }
        const center = box.x + box.anchor;
        painter.drawText(String(this.ast.numerator), center, box.y + data.numeratorBaseline, this.style);
        painter.drawRect(box.x, box.y + data.lineY, box.w, data.lineHeight, { fill: "#000" });
        painter.drawText(String(this.ast.denominator), center, box.y + data.denominatorBaseline, this.style);
    }
}