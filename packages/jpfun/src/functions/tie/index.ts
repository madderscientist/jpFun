import { ASTNodeBase, FunctionArgs, SourceSpan, ParserContext, ASTFunctionNode, ASTFunctionClass, type LengthValue } from "../ASTtypes.js";
import { Diagnostic, ErrorDiagnostic } from "../../diagnostic.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import {
    isVisualTemporalNode,
    type TemporalNodeBase,
    type VisualTemporalNode,
} from "../temporal.js";
import { pathBounds } from "../../layout/path.js";
import { getLayoutBounds } from "../../layout/engine.js";
import { lineEntryX, lineRightX } from "../../layout/range.js";
import type {
    AttachmentLayoutContext,
    LayoutAttachment,
    LayoutPoint,
    Rect,
} from "../../layout/types.js";
import type { Painter, PathCommand } from "../../render/types.js";
import type {
    PlaybackNote,
    PlaybackRelation,
    PlaybackRelationContext,
} from "../../playback/types.js";
import type { Track } from "../../lowering/track.js";

/** 被 @tie 引用过的端点 → 其上各连音线的最大弧高；播放也只索引这些端点，避免为全谱无关音符分配数组与 Map 节点 */
const tieEndpoints = new WeakMap<TemporalNodeBase, number>();
const notesByOriginNode = new WeakMap<
    readonly Readonly<PlaybackNote>[],
    Map<TemporalNodeBase, Readonly<PlaybackNote>[]>
>();

function endpointNotes(
    notes: readonly Readonly<PlaybackNote>[],
    endpoint: VisualTemporalNode,
): readonly Readonly<PlaybackNote>[] {
    let index = notesByOriginNode.get(notes);
    if (!index) {
        index = new Map();
        for (const note of notes) {
            for (const { node } of note.origins) {
                if (!tieEndpoints.has(node)) continue;
                const group = index.get(node);
                if (group) group.push(note);
                else index.set(node, [note]);
            }
        }
        notesByOriginNode.set(notes, index);
    }
    return index.get(endpoint) ?? [];
}

/** 弧带中部最大厚度与字号之比 */
const THICKNESS_RATIO = 0.09;
/** 参考弧线的跨度约为弧高的 5 倍；在 2.5em 处平滑达到 0.5em 上限 */
const AUTO_SPAN_RATIO = 2.5;
const AUTO_HEIGHT_RATIO = 0.5;
const CROSS_LINE_HEIGHT_RATIO = 0.45;

class TieFunction extends ASTFunctionNode {
    static override def = {
        name: ["tie"],
        description: "连音线",
        details: `\
~~~jpfun
1@a 2 3@b @tie(a, b, height=0.5em)
~~~
- **额外位置参数**：端点标签，按顺序连接；不足两个时向前查找最近的可标记对象，包括增时线

跨行时自动拆成多段。同轨同音且时间连续的音段建立播放连接：未另加修饰的后继音段并入前段共同展开（如 \`1 ^ $tr 1 @tie()\` 全程颤音），带独立修饰的后继音段从自身起点生效（如 \`1 1 ^ $tr @tie()\` 从第二拍开始颤音）。涉及增时线的连接仅绘制，不合并播放音符。`,
        allowExtraArgs: true,
        extraArgType: "label" as const,
        args: [{
            name: "height",
            namedOnly: true,
            description: "弧顶高出较高端点的距离；非正数按跨度自动取值，最高 0.5em，跨行时各段统一为 0.45em",
            type: "length" as const,
            default: { value: 0, unit: "em" as const },
        }, {
            name: "level",
            namedOnly: true,
            description: "同行同轨连续端点高差不超过此值时拉平到最高端点；0.23em 恰为一个八度点，非正数关闭",
            type: "length" as const,
            default: { value: 0, unit: "em" as const },
        }]
    };

    endPoints: ASTNodeBase[] = [];
    readonly height: number;
    readonly level: number;

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        // 命名选项统一解析默认值，位置参数仍全部作为端点
        [this.height, this.level] = (this.getArgValue(args, ctx) as LengthValue[]).map(length => Math.max(0, ctx.length2px(length)));
        for (const [key, value] of args) {
            if (typeof key === "number") this.endPoints.push(value as ASTFunctionNode);
        }
        // 数目不足，则找最近的；用 unshift 而不是按下标赋值，否则空洞会让 length 虚高、骗过下面的校验
        for (let k = ctx.labelableNodes.length - 1; this.endPoints.length < 2 && k >= 0; k--) {
            const candidate = ctx.labelableNodes[k];
            if (candidate && !this.endPoints.includes(candidate)) this.endPoints.unshift(candidate);
        }
        if (this.endPoints.length < 2) {
            throw new ErrorDiagnostic("E_NOT_ENOUGH_ARGS", "@{fn} 连音线需要至少两个端点", sourceSpan, { fn: "tie" });
        }
    }

    /**
     * tie 不推进时间
     * lowering 只把 AST 端点解析成稳定的 temporal 对象引用
     */
    override loweringEnter(ctx: LoweringContext) {
        const endPoints = this.endPoints
            .map(ast => ctx.getTemporalNodes(ast).at(-1))
            .filter((temporal): temporal is VisualTemporalNode => !!temporal && isVisualTemporalNode(temporal));

        if (endPoints.length < 2) {
            ctx.diagnostics.push(Diagnostic.warning.UnresolvedEndpoint("tie", this.sourceSpan));
        } else {
            ctx.addAttachment(new TieLayoutAttachment(endPoints, this.height, this.level, this.sourceSpan));
        }
        return [];
    }

    override toString(source: string) {
        const labels = this.endPoints.map(endpoint => (endpoint as ASTFunctionNode).label);
        if (labels.some(label => label === undefined)) return source.slice(this.sourceSpan.start, this.sourceSpan.end);
        return `@tie(${labels.join(", ")}, height=${this.height}px, level=${this.level}px)`;
    }
}

export const TieNode: ASTFunctionClass = TieFunction;

interface TieSegment extends Rect {
    commands: PathCommand[];
    line: number;
    track: Track;
}

class TieLayoutAttachment implements LayoutAttachment, PlaybackRelation {
    readonly kind = "tie";
    layer = "foreground" as const;
    private readonly size: number;
    /** 弧带中部厚度；两端收尖到 0。端点字号不随布局变化，可以一次算定 */
    private readonly thickness: number;

    constructor(
        readonly endPoints: VisualTemporalNode[],
        private readonly height: number,
        private readonly level: number,
        readonly sourceSpan: SourceSpan,
    ) {
        // 跨轨弧线必然穿过两轨之间，加高端点留空只会撑开轨距，因此只有同轨连音线按显式弧高留空
        const fixed = endPoints.every(endpoint => endpoint.track === endPoints[0].track) ? height : 0;
        for (const endpoint of endPoints) {
            const peak = tieEndpoints.get(endpoint);
            tieEndpoints.set(endpoint, Math.max(peak ?? 0, fixed || endpoint.ast.size * AUTO_HEIGHT_RATIO));
            if (peak !== undefined) continue;
            const prepareLayout = endpoint.prepareLayout;
            endpoint.prepareLayout = context => {
                prepareLayout.call(endpoint, context);
                const size = endpoint.ast.size;
                const left = endpoint.ports["body.left"]?.x ?? 0;
                const right = endpoint.ports["body.right"]?.x ?? endpoint.box.w;
                const halfWidth = Math.max(0, endpoint.box.anchor - left, right - endpoint.box.anchor);
                const u = Math.min(0.5, halfWidth / (size * AUTO_SPAN_RATIO));
                let t = Math.min(0.5, u / 0.75);
                for (let i = 0; i < 2; i++) t = Math.min(0.5, u / (0.75 * (1 + 2 * t * (1 - t))));
                // 上方留空使用没有 paint 的纯留白 decoration，以实现 tie 的避让效果，且 box 会忽略纯留白
                // 横排前跨度未知，按参考跨度估算弧线经过主体边缘时的高度，弧高取该端点上各连音线的最大值
                endpoint.decorations.push({
                    above: { order: 200, height: size * 0.1 + 4 * t * (1 - t) * tieEndpoints.get(endpoint)! },
                });
            };
        }
        this.size = Math.max(...endPoints.map(endpoint => endpoint.ast.size));
        this.thickness = Math.max(1.2, this.size * THICKNESS_RATIO);
    }

    /**
     * 为同轨、同音且时间相接的逻辑音段建立连接，各次反复及各段装饰保持独立
     * 此时只匹配来源和逻辑音高，实际子音是否能合并由声音展开后的核心处理
     */
    applyPlayback(context: PlaybackRelationContext) {
        // 整体端点可能包含和弦多个成员或多遍访问，每个首段分别寻找自己的连接链。
        for (const head of endpointNotes(context.notes, this.endPoints[0])) {
            let previous = head;
            // 按显式端点顺序延续；某一端点没有相接音段就停止，不能跨过缺口连接。
            for (let index = 1; index < this.endPoints.length; index++) {
                // connect 同时认领候选：配对冲突时继续找其他成员，重复声明可复用原配对。
                const next = endpointNotes(context.notes, this.endPoints[index]).find(note => note !== previous
                    && note.track === previous.track
                    && note.midi === previous.midi
                    && note.percussion === previous.percussion
                    && previous.end.equals(note.start)
                    && context.connect(previous, note));
                if (!next) break;
                previous = next;
            }
        }
    }

    createGeometry(context: AttachmentLayoutContext) {
        const segments = this.createSegments(context);
        const regions = segments.map(({ commands, ...region }) => region);
        const occupancy = regions.map(region => {
            // 只申报主体上方那一段，下半截由主体自己占；本行没有主体时就只有弧带本身
            // 用 getHostExtent 而不是 getRangeExtents：连音线只避让主体，彼此之间允许重叠
            const hostExtent = context.getHostExtent(region.line, region.track);
            const bottom = hostExtent
                ? Math.max(region.y, context.getVisualAxis(region.line, region.track) + hostExtent.top)
                : region.y + region.h;
            return { ...region, h: bottom - region.y };
        });
        return {
            regions,
            occupancy,
            paint(painter: Painter) {
                for (const segment of segments) {
                    // 弧带本身就是闭合轮廓，直接填充就能得到两端收尖、中部较粗的乐谱弧线
                    painter.drawPath(segment.commands, { fill: "#000" });
                }
            },
        };
    }

    private tiePort(node: VisualTemporalNode): LayoutPoint {
        const port = node.ports["tie.top"];
        if (port) {
            return {
                x: node.box.x + port.x,
                y: node.box.y + port.y,
            };
        }

        return {
            x: node.box.x + node.box.anchor,
            y: getLayoutBounds(node, true).y,
        };
    }

    /** 同行同轨的连续端点整段比较，高差不超过 level 时统一抬到最高端点，共用端点在两侧弧线上因此同高 */
    private levelPorts(lines: readonly number[]) {
        const ports = this.endPoints.map(node => this.tiePort(node));
        if (this.level <= 0) return ports;
        for (let start = 0, end = 1; start < ports.length; start = end++) {
            const { track } = this.endPoints[start];
            while (end < ports.length && lines[end] === lines[start] && this.endPoints[end].track === track) end++;
            const ys = ports.slice(start, end).map(port => port.y);
            const top = Math.min(...ys);
            // 阈值常取恰等于一个八度点高差的 0.23em，比较时留浮点容差
            if (Math.max(...ys) - top > this.level + 1e-6) continue;
            for (let k = start; k < end; k++) ports[k] = { x: ports[k].x, y: top };
        }
        return ports;
    }

    /** 根据端点固化后的行号选择同行弧线或跨行分段 */
    private createSegments(context: AttachmentLayoutContext) {
        const segments: TieSegment[] = [];
        const lines = this.endPoints.map(node => context.lineOf(node));
        const ports = this.levelPorts(lines);

        for (let i = 1; i < this.endPoints.length; i++) {
            // 标签书写顺序不保证时间顺序，先按谱面行升序规范化
            const [a, b] = lines[i - 1] > lines[i] ? [i, i - 1] : [i - 1, i];
            const startNode = this.endPoints[a];
            const endNode = this.endPoints[b];
            const start = ports[a];
            const end = ports[b];
            const first = lines[a], last = lines[b];

            if (first === last) {
                const startTop = this.hostTop(context, first, startNode.track);
                const endTop = this.hostTop(context, last, endNode.track);
                segments.push(this.arcSegment(
                    start,
                    end,
                    first,
                    startTop <= endTop ? startNode.track : endNode.track,
                ));
                continue;
            }

            const height = this.height > 0 ? this.height : this.size * CROSS_LINE_HEIGHT_RATIO;
            // 首行先起弧，再沿水平段延伸到当前谱面行最右侧
            segments.push(this.openingSegment(
                start,
                lineRightX(context, first),
                height,
                first,
                startNode.track,
            ));

            // 中间行可能没有任何可见对象，仍然需要逐行补一段水平线
            for (let line = first + 1; line < last; line++) {
                segments.push(this.horizontalSegment(
                    lineEntryX(context, line, startNode.track),
                    lineRightX(context, line),
                    this.hostTop(context, line, startNode.track) - height,
                    line,
                    startNode.track,
                ));
            }

            // 跳过声部名、大括号等位于端点列之前的系统前缀，再落弧到终点
            segments.push(this.closingSegment(
                lineEntryX(context, last, endNode.track),
                end,
                height,
                last,
                endNode.track,
            ));
        }
        return segments;
    }

    private resolveHeight(span: number) {
        if (this.height > 0) return this.height;
        const ratio = Math.min(1, span / (this.size * AUTO_SPAN_RATIO));
        return this.size * AUTO_HEIGHT_RATIO * ratio * (2 - ratio);
    }

    private hostTop(context: AttachmentLayoutContext, line: number, track: Track) {
        return context.getVisualAxis(line, track) + (context.getHostExtent(line, track)?.top ?? 0);
    }

    /** 一条三次贝塞尔的外缘配上反向内缘，得到两端收尖、中部最厚的乐谱弧线；弧高从较高端点量起 */
    private arcSegment(
        start: LayoutPoint,
        end: LayoutPoint,
        line: number,
        track: Track,
    ) {
        if (start.x > end.x) [start, end] = [end, start];

        const run = (end.x - start.x) * 0.25;
        const leftX = start.x + run;
        const rightX = end.x - run;
        const height = this.resolveHeight(end.x - start.x);
        const drop = Math.abs(end.y - start.y);
        const lift = cubicLift(height, drop);
        const inner = cubicLift(height - this.thickness, drop);

        const commands: PathCommand[] = [
            { op: "M", x: start.x, y: start.y },
            { op: "C", cx1: leftX, cy1: start.y - lift, cx2: rightX, cy2: end.y - lift, x: end.x, y: end.y },
            { op: "C", cx1: rightX, cy1: end.y - inner, cx2: leftX, cy2: start.y - inner, x: start.x, y: start.y },
            { op: "Z" },
        ];

        return makeSegment(commands, line, track);
    }

    /** 跨行首段：从端点起弧，随后水平延伸到右边界 */
    private openingSegment(
        start: LayoutPoint,
        right: number,
        height: number,
        line: number,
        track: Track,
    ) {
        const plateauY = start.y - height;
        const run = height * 1.2;
        right = Math.max(right, start.x + run);
        const curveX = start.x + run;
        const controlX = start.x + run * 0.45;
        const bottom = plateauY + this.thickness;

        return makeSegment([
            { op: "M", x: start.x, y: start.y },
            { op: "Q", cx: controlX, cy: plateauY, x: curveX, y: plateauY },
            { op: "L", x: right, y: plateauY },
            { op: "L", x: right, y: bottom },
            { op: "L", x: curveX, y: bottom },
            { op: "Q", cx: controlX, cy: bottom, x: start.x, y: start.y },
            { op: "Z" },
        ], line, track);
    }

    /** 跨行末段：从左边界水平进入，最后落弧到端点 */
    private closingSegment(
        left: number,
        end: LayoutPoint,
        height: number,
        line: number,
        track: Track,
    ) {
        const plateauY = end.y - height;
        const run = height * 1.2;
        left = Math.min(left, end.x - run);
        const curveX = end.x - run;
        const controlX = end.x - run * 0.45;
        const bottom = plateauY + this.thickness;

        return makeSegment([
            { op: "M", x: left, y: plateauY },
            { op: "L", x: curveX, y: plateauY },
            { op: "Q", cx: controlX, cy: plateauY, x: end.x, y: end.y },
            { op: "Q", cx: controlX, cy: bottom, x: curveX, y: bottom },
            { op: "L", x: left, y: bottom },
            { op: "Z" },
        ], line, track);
    }

    private horizontalSegment(
        left: number,
        right: number,
        y: number,
        line: number,
        track: Track,
    ) {
        return makeSegment([
            { op: "M", x: left, y },
            { op: "L", x: right, y },
            { op: "L", x: right, y: y + this.thickness },
            { op: "L", x: left, y: y + this.thickness },
            { op: "Z" },
        ], line, track);
    }
}

/**
 * 两控制点各自从端点抬高同一量，求该量使弧顶恰在较高端点上方 height；两端等高时即 height 的 4/3
 * 端点高差为 drop，令 v = 1/2 − t 消去驻点条件得 2v⁴ − (1 + 2·height/drop)·v + 3/8 = 0，
 * 该式在 (0, 1/2) 上递减且下凸，牛顿迭代从左侧单调收敛（高差达弧高 10⁶ 倍时 12 步仍到机器精度），回代得 drop·(1/4 − v²)/v
 */
function cubicLift(height: number, drop: number) {
    if (height <= 0) return 0;
    if (drop <= 0) return height * (4 / 3);
    const slope = 1 + 2 * height / drop;
    let v = 3 / (8 * slope);
    for (let i = 0; i < 12; i++) v -= (2 * v ** 4 - slope * v + 3 / 8) / (8 * v ** 3 - slope);
    return drop * (0.25 - v * v) / v;
}

function makeSegment(
    commands: PathCommand[],
    line: number,
    track: Track,
): TieSegment {
    return { commands, line, track, ...pathBounds(commands) };
}