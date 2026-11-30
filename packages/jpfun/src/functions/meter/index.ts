import { ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import { Fraction } from "../../fraction.js";
import type { LayoutBox, LayoutPrepareContext } from "../../layout/types.js";
import { ANCHOR_KEY, TemporalNodeBase, type TimeState } from "../temporal.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringResult } from "../../lowering/types.js";
import type { Painter, TextStyle } from "../../render/types.js";
import type { PlaybackEmitter } from "../../playback/types.js";
import { paintSymbol } from "../symbol/shape.js";
import { sanbanBounds, sanbanShapes } from "./shape.js";
import {
    ASTFunctionNode,
    type ASTFunctionClass,
    type ASTNodeBase,
    type FunctionArgs,
    type LengthValue,
    type ParserContext,
    type SourceSpan,
} from "../ASTtypes.js";

// 同一执行位置只关闭一次旧小节，保留最终拍号和最后源码边界
const changesByPosition = new WeakMap<TemporalNodeBase, {
    start: number; end: number; meter: MeterFunction;
}>();

export function meterChangeAt(node: TemporalNodeBase): MeterFunction | undefined {
    return changesByPosition.get(node)?.meter;
}

function recordMeasureChange(node: TemporalNodeBase, meter: MeterFunction) {
    const position = node.rootHost;
    const span = node.ast.sourceSpan;
    let change = changesByPosition.get(position);
    if (!change) changesByPosition.set(position, change = { start: span.start, end: span.end, meter });
    change.end = span.end;
    change.meter = meter;
}

class MeterFunction extends ASTFunctionNode {
    static override def = {
        name: ["meter"],
        description: "设置拍号",
        details: `\
~~~jpfun
@meter(6, 8)
~~~
设置 \`6/8\` 拍号：每小节含六个八分音符的时值。
分子或分母为 0 时表示散板。`,
        allowExtraArgs: false,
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
                default: { value: 0.7, unit: "em" } as LengthValue,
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
        this.size = ctx.length2px(size);
        this.strict = ctx.variables.strict;
    }

    override loweringEnter(ctx: LoweringContext) {
        ctx.deferFinalize(MeterFunction.loweringFinalize);
        return [new MeterTemporal(this)];
    }

    /**
     * 校验小节拍数
     * 第一小节特殊规则：只允许不满拍，但不能超拍
     */
    private static loweringFinalize(result: LoweringResult) {
        const measureStart = new Fraction();
        const measureLength = new Fraction();
        let active: MeterFunction | null = null;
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
                const change = changesByPosition.get(column[i]);
                if (!change) continue;
                closeMeasure(time, change.start);
                active = change.meter;
                measureStart.copyFrom(time);
                sourceStart = change.end;
            }
            if (column.mergeKey === ANCHOR_KEY) {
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

export const MeterNode: ASTFunctionClass = MeterFunction;

class MeterTemporal extends TemporalNodeBase {
    declare ast: MeterFunction;
    declare box: LayoutBox;

    private readonly style: TextStyle;
    private numeratorBaseline = 0;
    private denominatorBaseline = 0;
    private lineY = 0;
    private lineHeight = 0;

    constructor(ast: MeterFunction) {
        super();
        this.ast = ast;
        this.style = {
            fontSize: ast.size,
            fontFamily: ast.font,
            fontWeight: ast.weight,
            textAlign: "center",
            fill: "#000",
        };
        this.initLayoutBox();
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

    override prepareLayout(context: LayoutPrepareContext) {
        if (!this.ast.measureDuration) {
            this.box.w = this.ast.size * sanbanBounds.w / sanbanBounds.h;
            this.box.h = this.ast.size;
            this.box.anchor = this.box.w / 2;
            this.box.visualAxis = this.box.h / 2;
            return;
        }
        const num = context.textMeasurer.measureText(String(this.ast.numerator), this.style);
        const den = context.textMeasurer.measureText(String(this.ast.denominator), this.style);
        const gap = this.ast.size * 0.08;
        const padding = this.ast.size * 0.08;
        this.lineHeight = Math.max(1, this.ast.size * 0.06);
        this.numeratorBaseline = num.baseline;
        this.lineY = num.h + gap;
        this.denominatorBaseline = this.lineY + this.lineHeight + gap + den.baseline;
        this.box.w = Math.max(num.w, den.w) + padding * 2;
        this.box.h = this.lineY + this.lineHeight + gap + den.h;
        this.box.anchor = this.box.w / 2;
        // 分数线是拍号的视觉中心
        this.box.visualAxis = this.lineY + this.lineHeight / 2;
    }

    override paint(painter: Painter) {
        if (!this.ast.measureDuration) {
            paintSymbol(painter, sanbanShapes, sanbanBounds, this.box, this.ast.size / sanbanBounds.h);
            return;
        }
        const center = this.box.x + this.box.anchor;
        painter.drawText(String(this.ast.numerator), center, this.box.y + this.numeratorBaseline, this.style);
        painter.drawRect(this.box.x, this.box.y + this.lineY, this.box.w, this.lineHeight, { fill: "#000" });
        painter.drawText(String(this.ast.denominator), center, this.box.y + this.denominatorBaseline, this.style);
    }
}