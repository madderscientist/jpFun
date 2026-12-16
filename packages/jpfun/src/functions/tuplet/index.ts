import { ErrorDiagnostic } from "../../diagnostic.js";
import { Fraction } from "../../fraction.js";
import { getContentBounds } from "../../layout/host.js";
import { reserveSpan } from "../../layout/horizontal.js";
import { isLayoutAttachment, type AttachmentLayoutContext, type LineView, type LayoutAttachment, type LayoutContext } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { Track } from "../../lowering/track.js";
import { sizeOf, type TemporalNodeBase } from "../temporal.js";
import type { LoweringContent, LoweringGroup } from "../../lowering/types.js";
import type { Painter, TextStyle } from "../../render/types.js";
import {
    ASTFunctionNode,
    type ASTFunctionClass, type FunctionDef,
    type ASTNodeBase,
    type FunctionArgs,
    type ParserContext,
    type SourceSpan,
} from "../ASTtypes.js";

/**
 * 多连音是范围时值变换，不产生自己的 Temporal：
 * actual = 内容原总时值 / 最短正时值
 * 目标总时值 = 最短正时值 * normal
 */
export class TupletNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["tuplet"],
        description: "多连音",
        details: `\
~~~jpfun
@tuplet({1/ 2 3}, normal=4)
~~~
本例最短单位为八分音符，原内容占 5 个单位，缩放后占 4 个单位：形成五连音，总时长为一个二分音符`,
        args: [
            {
                type: "content" as const,
                description: "连音内容，各元素按同一比例缩放时值",
                default: null,
            },
            {
                name: "normal",
                description: "目标总时长，以内容中的最短时值为单位",
                type: "number" as const,
                default: null,
            },
        ],
    };

    readonly content: ASTNodeBase;
    readonly normal: number;
    readonly font: string;

    override get children() { return [this.content]; }

    override loweringEnter(ctx: LoweringContext) {
        const group: LoweringGroup & LoweringContent = {
            nodes: [],
            attachments: [],
            onTemporal(node) { group.nodes.push(node); },
            onAttachment(attachment) { group.attachments.push(attachment); },
        };
        ctx.beginLoweringGroup(this, group);
        return [];
    }

    override loweringExit(ctx: LoweringContext, _track: Track, timeOffset: Fraction) {
        const content = ctx.endLoweringGroup<LoweringGroup & LoweringContent>(this);

        // 零时长控制事件不构成连音单位，但稍后仍要随整组移动其开始位置。
        const positive = content.nodes.filter(event => event.T.compare(0) > 0);
        if (positive.length === 0) {
            throw new ErrorDiagnostic(
                "E_TUPLET_EMPTY",
                "@tuplet 的内容必须产生至少一个正时值事件",
                this.sourceSpan,
            );
        }

        // 一个 tuplet 只拥有一个时间游标和一条括线；并行分支无法用这组语义表达。
        const track = positive[0].track;
        if (positive.some(event => event.track !== track)) {
            throw new ErrorDiagnostic(
                "E_TUPLET_PARALLEL_CONTENT",
                "@tuplet 的内容不能包含并行音轨",
                this.sourceSpan,
            );
        }

        // writtenTotal / shortest 必须精确为整数，该整数就是谱面上显示的 actual
        const shortest = positive[0].T.clone();
        const writtenTotal = new Fraction();
        for (const event of positive) {
            if (event.T.compare(shortest) < 0) shortest.copyFrom(event.T);
            writtenTotal.add(event.T);
        }

        const units = writtenTotal.clone().div(shortest);
        const actual = units.numerator;
        if (units.denominator !== 1 || actual < 2 || !Number.isSafeInteger(actual)) {
            throw new ErrorDiagnostic(
                "E_TUPLET_NON_INTEGRAL_UNITS",
                "@tuplet 的总时值（{total} QN）必须是最短时值（{shortest} QN）的整数倍且至少包含 2 个单位（当前为 {units}）",
                this.sourceSpan,
                { total: writtenTotal, shortest, units },
            );
        }
        if (this.normal === actual) {
            throw new ErrorDiagnostic(
                "E_TUPLET_INVALID_RATIO",
                "@tuplet 的 normal 不能等于推导出的 actual ({actual})",
                this.sourceSpan,
                { actual },
            );
        }

        // 以作用域最早时间为仿射缩放原点，不能直接缩放绝对 t，否则嵌套位置会漂移。
        let start = content.nodes[0].t;
        for (let i = 1; i < content.nodes.length; i++) {
            if (content.nodes[i].t.compare(start) < 0) start = content.nodes[i].t;
        }
        start = start.clone();

        // t、T 与 lowering 游标必须一起修改；后继节点才会从缩放后的组尾继续。
        const offset = new Fraction();
        for (const event of content.nodes) {
            offset.copyFrom(event.t).sub(start).mul(this.normal, actual);
            event.t.copyFrom(start).add(offset);
            event.T.mul(this.normal, actual);
        }
        timeOffset.copyFrom(start).add(shortest.mul(this.normal));

        // 括线只依附可见主体；时值缩放本身仍覆盖所有收集到的事件。
        const visible = positive.filter(node => node.visual);
        if (visible.length >= 2) {
            const attachment = new TupletLayoutAttachment(visible, actual, this.sourceSpan, this.font, content);
            ctx.addAttachment(attachment);
        }
        return [];
    }

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        const [content, normal] = this.getArgValue(args, ctx) as [ASTNodeBase, number];
        this.font = ctx.variables.numberfont;
        // normal 是目标包含的“最短时值单位数”，不是 QN 数，也不是显示的 actual。
        if (!Number.isSafeInteger(normal) || normal <= 0) {
            throw new ErrorDiagnostic(
                "E_TUPLET_INVALID_NORMAL",
                "@tuplet 的 normal 必须是正整数",
                span,
            );
        }
        this.content = content;
        this.normal = normal;
        content.parent = this;
    }

    override toString(source: string) {
        return `@tuplet(${this.content.toString(source)}, ${this.normal})`;
    }
}

TupletNode satisfies ASTFunctionClass;

/**
 * 多连音括线是跨多个宿主的前景 attachment。lowering 冻结端点与 actual，
 * layout 根据最终宿主坐标测量数字和括线，paint 只回放已冻结的绝对几何。
 */
class TupletLayoutAttachment implements LayoutAttachment {
    readonly kind = "tuplet";
    layer = "foreground" as const;

    /** lowering 固化的连音语义；重复 layout 时保持不变 */
    readonly endPoints: readonly TemporalNodeBase[];
    private readonly actual: number;
    readonly sourceSpan: SourceSpan;

    /** 由端点最大字号冻结的绘制规格 */
    private readonly style: TextStyle;
    private readonly size: number;
    private readonly strokeWidth: number;

    constructor(endPoints: readonly TemporalNodeBase[], actual: number, sourceSpan: SourceSpan, font: string,
        private readonly content: LoweringContent) {
        this.endPoints = endPoints;
        this.actual = actual;
        this.sourceSpan = sourceSpan;
        this.size = endPoints.reduce((size, endpoint) => Math.max(size, sizeOf(endpoint)), 0);
        this.strokeWidth = Math.max(1, this.size * 0.055);
        this.style = Object.freeze({
            fontSize: this.size * 0.72,
            fontFamily: font,
            textAlign: "center",
            fill: "#000",
        });
    }

    /** 括线在作用域内的全部可见内容之上；控制事件只参与时值缩放 */
    reads() { return [...this.content.nodes.filter(node => node.visual), ...this.content.attachments.filter(isLayoutAttachment)]; }

    /**
     * 只有单段括线，没有跨谱面行的首段/末段几何；作用域内的关系越出这一行的部分不在括线之下。
     * 括线连同端钩的半个线宽与数字都落在首末端点的排版占用之内，包住它的框据此留边
     */
    prepareHorizontal(lines: readonly LineView[], { lineOf, hostOf, textMeasurer }: LayoutContext) {
        const head = this.endPoints[0];
        const tail = this.endPoints[this.endPoints.length - 1];
        const line = lineOf(head);
        if (this.endPoints.some(endpoint => lineOf(endpoint) !== line)) {
            throw new ErrorDiagnostic("E_TUPLET_CROSS_LINE", "@tuplet 的内容不能跨越谱面行", this.sourceSpan);
        }
        const view = lines[line];
        if (!view || head === tail) return;
        const width = textMeasurer.measureText(String(this.actual), this.style).w;
        const first = hostOf(head), last = hostOf(tail);
        // 括线从首端的 body.left 到末端的 body.right（见 createGeometry），端钩各有半个线宽在外，数字落在两钩内沿之间
        const half = this.strokeWidth / 2;
        reserveSpan(view, head, tail, {
            left: first.box.anchor - (first.ports["body.left"]?.x ?? 0) + half,
            right: (last.ports["body.right"]?.x ?? last.box.w) - last.box.anchor + half,
            width: width + 2 * this.strokeWidth,
        });
    }

    createGeometry(context: AttachmentLayoutContext) {
        const head = this.endPoints[0];
        if (context.lineOf(head) !== context.line) return { regions: [], paint() {} };
        const tail = this.endPoints[this.endPoints.length - 1];
        const first = context.hostOf(head);
        const last = context.hostOf(tail);

        // 括线覆盖首末主体的核心范围；没有 body 端口时回退到完整盒边界。
        const firstLeft = first.ports["body.left"]?.x ?? 0;
        const lastRight = last.ports["body.right"]?.x ?? last.box.w;
        let left = first.box.x + firstLeft;
        let right = last.box.x + lastRight;
        if (left > right) [left, right] = [right, left];

        // 数字位于跨度中心，水平线在数字两侧断开，并预留一个字号相关的空隙。
        const metrics = context.textMeasurer.measureText(String(this.actual), this.style);
        const center = (left + right) / 2;
        const textGap = this.size * 0.12;
        const hookHeight = this.size * 0.18;
        const hostGap = this.size * 0.14;
        // 避让首端所在行在跨度内的已定占用，并包住作用域内在本行的全部内容（含其他轨的分支与平移过的关系）
        const extent = context.getRangeExtents([head, tail], first.node.track);
        const hostTop = Math.min(extent?.top ?? context.getVisualAxis(first.node.track), getContentBounds(context, this.content)?.y ?? Infinity);
        const { strokeWidth } = this;
        const lineY = hostTop - hostGap - Math.max(hookHeight, metrics.h / 2);
        const hookBottom = lineY + hookHeight;
        const textBaseline = lineY - metrics.h / 2 + metrics.baseline;
        const textLeft = center - metrics.w / 2 - textGap;
        const textRight = center + metrics.w / 2 + textGap;
        // 先记录左右横线，再记录两端向下的短钩；短跨度允许省略横线但保留端钩
        const lines: [x1: number, y1: number, x2: number, y2: number][] = [];
        if (textLeft > left) lines.push([left, lineY, textLeft, lineY]);
        if (textRight < right) lines.push([textRight, lineY, right, lineY]);
        lines.push([left, lineY, left, hookBottom], [right, lineY, right, hookBottom]);

        // region 同时包含文字与描边，纵向求解为括线腾出空间；两者同中心，短跨度时数字更宽
        const halfStroke = strokeWidth / 2;
        const top = Math.min(lineY - metrics.h / 2, lineY - halfStroke);
        const bottom = Math.max(lineY + metrics.h / 2, hookBottom + halfStroke);
        const regions = [{
            x: Math.min(left - halfStroke, center - metrics.w / 2),
            y: top,
            w: Math.max(right - left + strokeWidth, metrics.w),
            h: bottom - top,
        }];
        const text = String(this.actual);
        const style = this.style;
        return {
            regions,
            paint(painter: Painter) {
                const lineStyle = { stroke: "#000", strokeWidth };
                for (const [x1, y1, x2, y2] of lines) {
                    painter.drawLine(x1, y1, x2, y2, lineStyle);
                }
                painter.drawText(text, center, textBaseline, style);
            },
        };
    }
}