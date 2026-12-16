import type {
    AttachmentLayoutContext,
    AttachmentRead,
    LayoutAttachment,
    LayoutHost,
    LayoutContext,
    LineView,
} from "../../layout/types.js";
import { reserveSpan } from "../../layout/horizontal.js";
import { localBounds } from "../../layout/host.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import { MERGE_KEY_ANCHOR, type TemporalNodeBase } from "../temporal.js";
import type { Painter, TextMeasurer, TextStyle } from "../../render/types.js";
import type { PlaybackColumnOf, PlaybackFlow, PlaybackFlowHook } from "../../playback/types.js";
import { repeatPass } from "../bar/index.js";
import {
    ASTFunctionNode,
    type ASTFunctionClass, type FunctionDef,
    type ASTNodeBase,
    type FunctionArgs,
    type ParserContext,
    type SourceSpan,
} from "../ASTtypes.js";
import { Diagnostic, ErrorDiagnostic } from "../../diagnostic.js";

export class VoltaNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["volta"],
        description: "反复的跳房子",
        details: `\
~~~jpfun
|: 1 2 | 3@a 4@b :| 5@c 6@d | 7
@volta(a, b, 1) @volta(c, d, 2)
~~~
- **额外位置参数**：更多遍数；例如 \`@volta(a, b, 1, 2)\` 让前两遍共用一个房子。遍数顺序不限，谱面按升序显示。
- **\`open=true\`**：去掉终点竖钩，画成开放房子，常用于最后一个房子；括线终点仍由 \`to\` 决定。

本例第一遍演奏 \`a\` 到 \`b\`，第二遍演奏 \`c\` 到 \`d\`。
播放区间包含终点事件的完整时值，但不包含其结束时刻的小节线或后续事件。`,
        extraArgs: "number" as const,
        args: [
            {   // 本来设计是函数包裹，但这样实现不了跨行的房子，所以改为关系型
                name: "from",
                description: "区间起点的标签，区间允许跨谱面行",
                type: "label" as const,
                default: null,
            },
            {
                name: "to",
                description: "区间终点的标签",
                type: "label" as const,
                default: null,
            },
            {
                // 不给默认值：房子上的数字本来就是谱面的一部分，漏写会让整段被静默跳过
                name: "pass",
                description: "进入此区间的演奏遍数，须为正整数",
                type: "number" as const,
                default: null,
            },
            {
                name: "open",
                namedOnly: true,
                description: "是否去掉终点向下竖钩",
                type: "boolean" as const,
                default: false,
            },
        ],
    };

    readonly from: ASTFunctionNode;
    readonly to: ASTFunctionNode;
    /** 进入本房子的遍数，升序去重 */
    readonly passes: readonly number[];
    /** 调用时的字号，作为数字与括线的尺寸基准 */
    readonly size: number;
    readonly font: string;
    readonly open: boolean;

    /** volta 不推进时间，只把 AST 端点解析成稳定的 temporal 引用 */
    override loweringEnter(ctx: LoweringContext) {
        const from = ctx.getTemporalNodes(this.from).at(0)?.rootHost;
        const to = ctx.getTemporalNodes(this.to).at(-1)?.rootHost;
        if (!from || !to) {
            ctx.diagnostics.push(Diagnostic.warning.UnresolvedEndpoint("volta", this.sourceSpan));
            return [];
        }
        ctx.addAttachment(new VoltaAttachment(this, from, to));
        return [];
    }

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        const [from, to, pass, open] = this.getArgValue(args, ctx) as [ASTFunctionNode, ASTFunctionNode, number, boolean];
        this.open = open;
        this.font = ctx.variables.numberfont;
        // 第一个遍数走 def.args，其余的落在 extraArgs 里，按位置索引取
        const passes = new Set([pass]);
        for (let i = 3; args.has(i); i++) passes.add(args.get(i) as number);
        this.from = from;
        this.to = to;
        this.passes = [...passes].sort((a, b) => a - b);
        this.size = ctx.variables.fontsize;
        if (this.passes.some(value => !Number.isSafeInteger(value) || value <= 0)) {
            throw new ErrorDiagnostic(
                "E_VOLTA_INVALID_PASS",
                "@volta 的遍数必须是正整数",
                span,
            );
        }
    }

    override toString(source: string) {
        const name = (node: ASTFunctionNode) => node.label ?? node.toString(source);
        return `@volta(${name(this.from)}, ${name(this.to)}, ${this.passes.join(", ")}, open=${this.open})`;
    }
}

VoltaNode satisfies ASTFunctionClass;

/** 取 ANCHOR 列的几何宿主 */
function barIn(column: readonly LayoutHost[] | undefined) {
    if (column?.[0]?.node.mergeKey !== MERGE_KEY_ANCHOR) return undefined;
    return column[0];
}

class VoltaAttachment implements LayoutAttachment, PlaybackFlow {
    readonly kind = "volta";
    layer = "foreground" as const;

    constructor(
        private readonly ast: VoltaNode,
        readonly from: TemporalNodeBase,
        readonly to: TemporalNodeBase,
    ) {}

    get sourceSpan(): SourceSpan { return this.ast.sourceSpan; }
    get endPoints() { return [this.from, this.to] as const; }

    /** 房子只决定跳不跳过本列；遍数怎么数、什么时候回跳都归小节线 */
    playbackFlow(columnOf: PlaybackColumnOf): PlaybackFlowHook | undefined {
        const from = columnOf(this.from);
        const to = columnOf(this.to);
        if (from === undefined || to === undefined) return;
        const start = Math.min(from, to);
        const tail = (this.from.t.compare(this.to.t) || this.from.T.compare(this.to.T)) > 0
            ? this.from : this.to;
        const end = columnOf(tail, "end");
        if (end === undefined) return;
        return {
            range: [start, end],
            // 这里还是会和 bar 耦合。但只有bar有反复功能，不值得抽取为系统机制
            run: cursor => this.ast.passes.includes(repeatPass(cursor, start))
                ? undefined
                : { kind: "jump", column: end + 1 },
        };
    }

    /** 首末列的首个主体与紧邻的小节线，两端贴着它们；标签不可见或不在列中时不画 */
    private anchorsOf(lines: readonly LineView[], { lineOf, scratch }: LayoutContext) {
        return scratch(this, () => {
            if (!this.from.visual || !this.to.visual) return undefined;
            const locate = (node: TemporalNodeBase) => {
                const line = lineOf(node);
                const view = lines[line];
                return { line, view, column: view.columnOf(node) };
            };
            // 两个标签谁写在前面不一定，按谱面顺序摆正
            let [from, to] = [locate(this.from), locate(this.to)];
            if (from.line > to.line || (from.line === to.line && from.column > to.column)) [from, to] = [to, from];
            if (from.column < 0 || to.column < 0) return undefined;
            return {
                firstLine: from.line,
                lastLine: to.line,
                head: from.view.columns[from.column][0],
                tail: to.view.columns[to.column][0],
                leftBar: barIn(from.view.columns[from.column - 1]),
                rightBar: barIn(to.view.columns[to.column + 1]),
            };
        });
    }

    /** 房子在整个系统之上，读它所跨的各个整行（中间行即使空白也要补满），两端随首末主体或小节线，跨行时断开的一端锚定在行结构上 */
    reads(lines: readonly LineView[], context: LayoutContext): readonly AttachmentRead[] {
        const anchors = this.anchorsOf(lines, context);
        if (!anchors) return [];
        const { firstLine, lastLine, head, tail, leftBar, rightBar } = anchors;
        const reads: AttachmentRead[] = [head, tail, leftBar, rightBar].flatMap(host => host ? [host.node] : []);
        for (let line = firstLine; line <= lastLine; line++) {
            reads.push(lines[line], ...firstLine < lastLine ? [{ line, track: (line === lastLine ? tail : head).node.track }] : []);
        }
        return reads;
    }

    /** 遍数标签从房子左端起，不压首端钩的内沿：startWidth 是房子左端（含半个线宽）到标签右缘 */
    private label(textMeasurer: TextMeasurer) {
        const { size, font, passes } = this.ast;
        const style: TextStyle = { fontSize: size * 0.6, fontFamily: font, textAlign: "left", fill: "#000" };
        const text = passes.map(pass => `${pass}.`).join("");
        const metrics = textMeasurer.measureText(text, style);
        const strokeWidth = Math.max(1, size * 0.055);
        const textX = Math.max(size * 0.15, strokeWidth / 2);
        return { style, text, metrics, strokeWidth, textX, startWidth: Math.max(strokeWidth, strokeWidth / 2 + textX + metrics.w) };
    }

    /**
     * 同一行上房子伸出两端锚点的距离与最小外宽（见 reserveSpan）。两端的位置见 createGeometry：左端在小节线右侧 5 处或首个主体的 body.left，
     * 右端在小节线上或末个主体的 body.right，线宽各有一半在外；跨列的闭合房子的标签不越过末端钩
     */
    private extent(
        { head, tail, leftBar, rightBar }: { head: LayoutHost; tail: LayoutHost; leftBar?: LayoutHost; rightBar?: LayoutHost },
        textMeasurer: TextMeasurer,
    ) {
        const { strokeWidth, startWidth } = this.label(textMeasurer);
        const local = !leftBar && !rightBar && head === tail;
        return {
            left: (leftBar ? -5 : head.box.anchor - (head.ports["body.left"]?.x ?? 0)) + strokeWidth / 2,
            right: (rightBar ? 0 : (tail.ports["body.right"]?.x ?? tail.box.w) - tail.box.anchor) + strokeWidth / 2,
            width: startWidth + (local || this.ast.open ? 0 : strokeWidth),
        };
    }

    /**
     * 两端都落在这个主体上（同一列的首个主体，旁边没有吸附的小节线）的房子只画在它上面：此时列拓扑已定，
     * 标签作为它在这个主体上的墨迹报出（只知道横向范围，记成内容框顶上零高的矩形），让包住它的框容下；让位仍由 prepareHorizontal 声明
     */
    reserve(host: LayoutHost, context: LayoutContext, line?: LineView) {
        if (!line || this.from !== this.to) return;
        const lines: LineView[] = [];
        lines[line.index] = line;
        const anchors = this.anchorsOf(lines, context);
        if (!anchors || anchors.head !== host || anchors.leftBar || anchors.rightBar) return;
        const { left, right, width } = this.extent(anchors, context.textMeasurer);
        return { x: host.box.anchor - left, y: localBounds(host, true).y, w: Math.max(width, left + right), h: 0 };
    }

    /** 房子在同一行上容下自己的标签：不足时撑开两端（小节线或首末主体）之间的距离，同列时向右让出 */
    prepareHorizontal(lines: readonly LineView[], context: LayoutContext) {
        const anchors = this.anchorsOf(lines, context);
        if (!anchors || anchors.firstLine !== anchors.lastLine) return;
        const { leftBar, rightBar, head, tail } = anchors;
        reserveSpan(lines[anchors.firstLine], (leftBar ?? head).node, (rightBar ?? tail).node, this.extent(anchors, context.textMeasurer));
    }

    createGeometry(context: AttachmentLayoutContext) {
        const { line } = context;
        const { firstLine, lastLine, head, tail, leftBar, rightBar } = this.anchorsOf(context.lines, context)!;
        const closed = !this.ast.open;

        const size = this.ast.size;
        const { style, text, metrics, strokeWidth, textX, startWidth } = this.label(context.textMeasurer);
        const halfStroke = strokeWidth / 2;
        const hook = metrics.h * 1.2;
        // 标签在下折钩的高度里垂直居中
        const textY = (hook - metrics.h) / 2 + metrics.baseline + 2;
        const startBottom = Math.max(hook + halfStroke, textY - metrics.baseline + metrics.h);
        const gap = size * 0.2;

        // 房子挂在最上方的行上；中间行可能整行空白，没有内容可以参照，退到它的轴上
        let topTrack = head.node.track;
        for (const track of context.lines[line].trackRuns.keys()) {
            if (context.getVisualAxis(track) < context.getVisualAxis(topTrack)) topTrack = track;
        }
        const hostTop = (line !== firstLine && line !== lastLine
            ? context.getRangeExtents()
            : context.getRangeExtents([head.node, tail.node]))?.top ?? context.getVisualAxis(topTrack);

        // 换行断点跟随系统的视觉边界；空行没有主体时仍退到内容区页边
        const span = context.lineSpan(line, topTrack);
        const rawLeft = line !== firstLine ? span.left
            : leftBar ? leftBar.box.x + leftBar.box.anchor + 5 // 5是防止前后房子竖线重合
                : head.box.x + (head.ports["body.left"]?.x ?? 0);
        const rawRight = line !== lastLine ? span.right
            : rightBar ? rightBar.box.x + rightBar.box.anchor
                : tail.box.x + (tail.ports["body.right"]?.x ?? tail.box.w);
        const left = Math.min(rawLeft, rawRight);
        const right = Math.max(rawLeft, rawRight);
        const part = (x: number, w: number, bottom: number) => ({ x, y: -halfStroke, w, h: bottom + halfStroke });
        const parts = [part(left - halfStroke, right - left + strokeWidth, halfStroke)];
        if (line === firstLine) {
            parts.push(part(left - halfStroke, startWidth, startBottom));
        }
        if (line === lastLine && closed) {
            parts.push(part(right - halfStroke, strokeWidth, hook + halfStroke));
        }
        // 括线的高度由最紧的那条轨决定
        let lineY = Infinity;
        for (const part of parts) {
            const extent = context.getRangeExtents({ left: part.x, right: part.x + part.w });
            if (extent) lineY = Math.min(lineY, extent.top - gap - (part.y + part.h));
        }
        if (lineY === Infinity) lineY = hostTop - gap - halfStroke;
        for (const part of parts) part.y += lineY;

        return {
            regions: [{
                ...parts[0],
                w: Math.max(...parts.map(part => part.x + part.w)) - parts[0].x,
                h: Math.max(...parts.map(part => part.h)),
            }],
            occupancy: parts,
            paint(painter: Painter) {
                const lineStyle = { stroke: "#000", strokeWidth };
                painter.drawLine(left, lineY, right, lineY, lineStyle);
                // 只有房子真正开始和结束的那一端才下折
                if (line === firstLine) {
                    painter.drawLine(left, lineY, left, lineY + hook, lineStyle);
                    painter.drawText(text, left + textX, lineY + textY, style);
                }
                if (line === lastLine && closed) painter.drawLine(right, lineY, right, lineY + hook, lineStyle);
            },
        };
    }
}
