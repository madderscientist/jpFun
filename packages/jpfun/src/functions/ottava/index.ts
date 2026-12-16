import { Diagnostic, ErrorDiagnostic } from "../../diagnostic.js";
import { localBounds, unionLayoutBoxes } from "../../layout/host.js";
import { reserveSpan } from "../../layout/horizontal.js";
import type { AttachmentLayoutContext, LayoutAttachment, LayoutContext, LayoutHost, LayoutRegion, LineView } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringResult } from "../../lowering/types.js";
import type { Painter, TextMeasurer, TextStyle } from "../../render/types.js";
import {
    ASTFunctionNode, type ASTFunctionClass, type FunctionDef, type ASTNodeBase, type FunctionArgs,
    type ParserContext, type SourceSpan,
} from "../ASTtypes.js";
import type { TemporalNodeBase } from "../temporal.js";

export class OttavaNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["ottava"],
        description: "八度号",
        details: `\
~~~jpfun
1@a 2 3 -@b | 4
@ottava(a, b, 1)
~~~
\`shift\` 为非零整数八度数，正数在上方标高八度号，负数在下方标低八度号，默认 \`1\`。标签使用谱面数字字体的斜体。`,
        args: [
            {
                description: "起点标签",
                type: "label" as const,
                default: null
            },
            {
                description: "终点标签",
                type: "label" as const,
                default: null
            },
            {
                name: "shift",
                description: "非零整数八度数，正数为高，负数为低",
                type: "number" as const,
                default: 1
            },
        ],
    };

    private static loweringFinalize(result: LoweringResult) {
        const ottavasByTrack = new Map<TemporalNodeBase["track"], { start: TemporalNodeBase["t"]; end: TemporalNodeBase["t"]; shift: number }[]>();
        for (const attachment of result.attachments) {
            if (!(attachment instanceof OttavaAttachment)) continue;
            const [from, to] = attachment.endPoints;
            const entry = { start: from.t, end: to.t.clone().add(to.T), shift: attachment.ast.shift * 12 };
            const list = ottavasByTrack.get(from.track);
            if (list) list.push(entry);
            else ottavasByTrack.set(from.track, [entry]);
        }
        if (ottavasByTrack.size === 0) return;
        for (const list of ottavasByTrack.values()) {
            list.sort((left, right) => left.start.compare(right.start));
        }
        for (const nodes of result.astToTemporal.values()) {
            for (const node of nodes) {
                if (!node.playbackState) continue;
                const host = node.rootHost;
                const ottavas = ottavasByTrack.get(host.track);
                if (!ottavas) continue;
                let shift = 0;
                for (const ottava of ottavas) {
                    if (host.t.compare(ottava.start) < 0) break;
                    if (host.t.compare(ottava.end) < 0) {
                        shift += ottava.shift;
                    }
                }
                if (shift !== 0) {
                    node.playbackState = {
                        ...node.playbackState,
                        pitchShift: (node.playbackState.pitchShift ?? 0) + shift,
                    };
                }
            }
        }
    }

    readonly from: ASTFunctionNode;
    readonly to: ASTFunctionNode;
    readonly shift: number;
    readonly size: number;
    readonly font: string;

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        const [from, to, shift] = this.getArgValue(args, ctx) as [ASTFunctionNode, ASTFunctionNode, number];
        if (!Number.isSafeInteger(shift) || shift === 0 || !Number.isSafeInteger(shift * 12)) {
            throw new ErrorDiagnostic("E_OTTAVA_INVALID_SHIFT", "@ottava 的 shift 必须为有效的非零整数", span);
        }
        this.from = from;
        this.to = to;
        this.shift = shift;
        this.size = ctx.variables.fontsize;
        this.font = ctx.variables.numberfont;
    }

    override loweringEnter(ctx: LoweringContext) {
        const head = ctx.getTemporalNodes(this.from).at(0)?.rootHost;
        const tail = ctx.getTemporalNodes(this.to).at(-1)?.rootHost;
        if (!head?.visual || !tail?.visual) {
            ctx.diagnostics.push(Diagnostic.warning.UnresolvedEndpoint("ottava", this.sourceSpan));
            return [];
        }
        if (head.track !== tail.track) {
            throw new ErrorDiagnostic("E_OTTAVA_CROSS_TRACK", "@ottava 的两个端点必须位于同一音轨", this.sourceSpan);
        }
        ctx.addAttachment(new OttavaAttachment(this, head, tail));
        ctx.deferFinalize(OttavaNode.loweringFinalize);
        return [];
    }

    override toString(source: string) {
        const name = (node: ASTNodeBase) =>
            (node instanceof ASTFunctionNode ? node.label : undefined) ?? node.toString(source);
        return `@ottava(${name(this.from)}, ${name(this.to)}, ${this.shift})`;
    }
}

OttavaNode satisfies ASTFunctionClass;

class OttavaAttachment implements LayoutAttachment {
    readonly kind = "ottava";
    readonly layer = "foreground" as const;
    readonly endPoints: readonly [TemporalNodeBase, TemporalNodeBase];

    constructor(
        readonly ast: OttavaNode,
        from: TemporalNodeBase,
        to: TemporalNodeBase,
    ) {
        this.endPoints = (from.t.compare(to.t) || from.order - to.order) > 0
            ? [to, from] : [from, to];
    }

    get sourceSpan() { return this.ast.sourceSpan; }

    /** 标号写在首端的 body.left 处 */
    private label(textMeasurer: TextMeasurer) {
        const { size, font, shift } = this.ast;
        const text = String(Math.abs(shift) * 7 + 1);
        const style: TextStyle = { fontSize: size * 0.6, fontFamily: font, fontStyle: "italic", textAlign: "left", fill: "#000" };
        return { text, style, metrics: textMeasurer.measureText(text, style), strokeWidth: Math.max(0.75, size * 0.035) };
    }

    /**
     * 同一行上八度号伸出两端锚点的距离与最小外宽（见 reserveSpan）：标号从首端的 body.left 起，末端钩的半个线宽在 body 之外；
     * 跨列时标号不越过末端钩；同一主体上的末端钩可能伸到标号左边（如零宽的增时线），外沿也算上它
     */
    private extent(from: LayoutHost, to: LayoutHost, textMeasurer: TextMeasurer) {
        const { metrics, strokeWidth } = this.label(textMeasurer);
        const start = from.ports["body.left"]?.x ?? 0;
        const end = to.ports["body.right"]?.x ?? to.box.w;
        const over = from === to ? Math.max(0, start - end + strokeWidth / 2) : 0;
        return {
            left: from.box.anchor - start + over,
            right: end - to.box.anchor + strokeWidth / 2,
            width: metrics.w + (from === to ? over : strokeWidth),
        };
    }

    /** 只挂在一个占列主体上的八度号只画在它上面：标号与末端钩作为墨迹报出（只知道横向范围，记成内容框顶上零高的矩形），让包住它的框容下；让位仍由 prepareHorizontal 声明 */
    reserve(host: LayoutHost, { textMeasurer }: LayoutContext, line?: LineView) {
        const [head, tail] = this.endPoints;
        if (head !== tail || !line || line.columnOf(head) < 0) return;
        const { left, right, width } = this.extent(host, host, textMeasurer);
        return { x: host.box.anchor - left, y: localBounds(host, true).y, w: Math.max(width, left + right), h: 0 };
    }

    /** 首末端点在同一行时，八度号容下自己的标号：不足时撑开两端之间的距离，同列时向右让出 */
    prepareHorizontal(lines: readonly LineView[], { lineOf, hostOf, textMeasurer }: LayoutContext) {
        const [head, tail] = this.endPoints;
        const view = lines[lineOf(head)];
        if (!view || lineOf(tail) !== view.index || view.columnOf(head) < 0 || view.columnOf(tail) < 0) return;
        reserveSpan(view, head, tail, this.extent(hostOf(head), hostOf(tail), textMeasurer));
    }

    createGeometry(context: AttachmentLayoutContext) {
        const { line } = context;
        const [head, tail] = this.endPoints;
        const firstLine = context.lineOf(head);
        const lastLine = context.lineOf(tail);
        if (context.lines[firstLine].columnOf(head) < 0 || context.lines[lastLine].columnOf(tail) < 0) {
            return { regions: [], paint() {} };
        }
        const [from, to] = this.endPoints.map(context.hostOf);

        const { size, shift } = this.ast;
        const above = shift > 0;
        const track = from.node.track;
        const { text, style, metrics, strokeWidth } = this.label(context.textMeasurer);
        const lineStyle = { stroke: "#000", strokeWidth };
        const dash = size * 0.22;
        const dashStep = dash + size * 0.14;
        const halfStroke = strokeWidth / 2;
        const hook = size * 0.45;
        const gap = size * 0.2;
        const labelGap = size * 0.08;
        const labelTop = above ? -halfStroke : halfStroke - metrics.h;
        const labelY = labelTop + metrics.baseline;
        const first = line === firstLine;
        const last = line === lastLine;
        const span = context.lineSpan(line, track);
        let left = first ? from.box.x + (from.ports["body.left"]?.x ?? 0) : span.left;
        let right = last ? to.box.x + (to.ports["body.right"]?.x ?? to.box.w) : span.right;
        if (left > right) [left, right] = [right, left];
        const lineStart = first ? left + metrics.w + labelGap : left;
        const part = (x: number, y: number, w: number, h: number): LayoutRegion => ({ x, y, w, h });
        const parts = lineStart < right
            ? [part(lineStart - halfStroke, -halfStroke, right - lineStart + strokeWidth, strokeWidth)] : [];
        if (first) parts.push(part(left, labelTop, metrics.w, metrics.h));
        if (last) parts.push(part(right - halfStroke, above ? -halfStroke : -hook - halfStroke,
            strokeWidth, hook + strokeWidth));
        const region = part(0, 0, 0, 0);
        unionLayoutBoxes(region, parts);

        // 八度号只避让本轨所在的行，占用记在这一行上，其他行由纵向求解推开
        const axis = context.getVisualAxis(track);
        let lineY = above ? Infinity : -Infinity;
        for (const part of parts) {
            const extent = context.getRangeExtents({ left: part.x, right: part.x + part.w }, track);
            if (!extent) continue;
            lineY = above
                ? Math.min(lineY, extent.top - gap - part.y - part.h)
                : Math.max(lineY, extent.bottom + gap - part.y);
        }
        if (!Number.isFinite(lineY)) {
            const extent = context.getRangeExtents(first || last ? this.endPoints : undefined, track);
            lineY = above
                ? (extent?.top ?? axis) - gap - (region.y + region.h)
                : (extent?.bottom ?? axis) + gap - region.y;
        }
        for (const part of parts) part.y += lineY;
        region.y += lineY;

        return {
            regions: [region],
            occupancy: parts,
            paint(painter: Painter) {
                for (let x = lineStart; x < right; x += dashStep) {
                    painter.drawLine(x, lineY, Math.min(x + dash, right), lineY, lineStyle);
                }
                if (first) painter.drawText(text, left, lineY + labelY, style);
                if (last) painter.drawLine(right, lineY, right, lineY + (above ? hook : -hook), lineStyle);
            },
        };
    }
}
