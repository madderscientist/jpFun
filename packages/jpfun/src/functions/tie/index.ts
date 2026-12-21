import { type ASTNodeBase, type FunctionArgs, type SourceSpan, type ParserContext, ASTFunctionNode, type ASTFunctionClass, type FunctionDef, type LengthValue, argValues } from "../ASTtypes.js";
import { Diagnostic, ErrorDiagnostic } from "../../diagnostic.js";
import { deSugarTieAtom } from "./sugar.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import { sizeOf, type TemporalNodeBase } from "../temporal.js";
import { pathBounds } from "../../layout/path.js";
import { getLayoutBounds, reserveHost } from "../../layout/host.js";
import type {
    AttachmentLayoutContext,
    LayoutAttachment,
    LayoutHost,
    LayoutPoint,
    LayoutContext,
    LineView,
    Rect,
} from "../../layout/types.js";
import type { Painter, PathCommand } from "../../render/types.js";
import type {
    PlaybackNote,
    PlaybackRelation,
    PlaybackRelationContext,
} from "../../playback/types.js";
import type { Track } from "../../lowering/track.js";

/** 轨所在的行在本行延续段的基线上沿：有实高自身主体时只避让主体（同层连音线允许重叠），否则缓存子树/空行相对行轴的上沿 */
function hostsTop(context: AttachmentLayoutContext, track: Track, span: { readonly left: number; readonly right: number }) {
    const view = context.lines[context.line];
    // 相对行轴的上沿不随放置与平移变化，本轮各行各算一次
    const known = context.scratch(hostsTop, () => new Map<LineView, Map<Track, number>>());
    let tops = known.get(view);
    if (!tops) {
        known.set(view, tops = new Map());
        for (const [lane, run] of view.trackRuns) {
            const key = context.rowOf(lane);
            let top = tops.get(key) ?? Infinity;
            for (const host of run) {
                const bounds = getLayoutBounds(host);
                if (bounds.h <= 0) continue;
                top = Math.min(top, bounds.y - host.box.y - host.box.visualAxis);
            }
            if (top < Infinity) tops.set(key, top);
        }
    }
    const key = context.rowOf(track);
    const axis = context.getVisualAxis(track);
    let top = tops.get(key);
    if (top === undefined) {
        const extent = context.getRangeExtents(span, track)?.top;
        tops.set(key, top = extent === undefined ? 0 : extent - axis);
    }
    return axis + top;
}

/** lowering 时标记连音线端点，播放只索引它们 */
const TIE_ENDPOINT = Symbol("tie.endpoint");
type TieEndpoint = TemporalNodeBase & { [TIE_ENDPOINT]?: true };
const TIE_NOTES = Symbol("tie.notes");

function endpointNotes(
    context: PlaybackRelationContext & { [TIE_NOTES]?: Map<TemporalNodeBase, Readonly<PlaybackNote>[]> },
    endpoint: TemporalNodeBase
): readonly Readonly<PlaybackNote>[] {
    let index = context[TIE_NOTES];
    if (!index) {
        index = context[TIE_NOTES] = new Map();
        for (const note of context.notes) {
            const leaf = note.origins.at(-1)?.node;
            for (const { node } of note.origins) {
                if (!(TIE_ENDPOINT in node) || (leaf && leaf.track !== node.track)) continue;
                const group = index.get(node);
                if (group) group.push(note);
                else index.set(node, [note]);
            }
        }
    }
    return index.get(endpoint) ?? [];
}

/** 弧带中部最大厚度与字号之比 */
const THICKNESS_RATIO = 0.09;
/** 自动弧高的渐近上限与半高跨度（相对端点字号）；跨度为 2.4em 时恰取上限的一半 0.5em */
const AUTO_MAX_HEIGHT_RATIO = 1;
const AUTO_HALF_SPAN_RATIO = 2.4;
const CROSS_LINE_HEIGHT_RATIO = 0.45;

/** 弧线控制点横距：短弧取跨度 1/4，长弧温和收敛以稳定起落斜率，避免嵌套弧交叉 */
const arcHandleRun = (span: number, size: number) => Math.min(span * 0.25, size * 0.4 + span * 0.05);

const autoTieHeight = (span: number, size: number) =>
    span <= 0 ? 0 : size * AUTO_MAX_HEIGHT_RATIO * (2 / Math.PI) * Math.atan(span / (size * AUTO_HALF_SPAN_RATIO));

export class TieNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["tie"],
        description: "连音线",
        details: `\
~~~jpfun
(1 2 3)  % 或 (1 (2) 3) 连续连音
1@a 2 3@b @tie(a, b, height=0.5em)
~~~
- **括号简写**：\`(…)\` 连接首尾端点，支持嵌套与连续连音 \`(1 (2) 3)\`，并可跨 \`{\`/\`}\` 与同编制 \`N:\` 系统边界；\`(\` 处快照 \`tie.height\` 与 \`tie.level\` 默认值
  - 括号不穿越 \`@grace\`（\`<\`/\`>\`）、\`@up\`/\`@down\`（\`^\`/\`_\`）隔离域及不同音轨/声部；这类跨成员或跨声部连线请使用 \`@标签\` + \`@tie(a, b)\`
- **额外位置参数**：端点标签，按顺序连接；不足两个时向前查找最近的可标记对象，包括增时线

跨行时自动拆成多段。同轨同音且时间连续的音段建立播放连接：未另加修饰的后继音段并入前段共同展开（如 \`1 ^ $tr 1 @tie()\` 全程颤音），带独立修饰的后继音段从自身起点生效（如 \`1 1 ^ $tr @tie()\` 从第二拍开始颤音）。涉及增时线的连接仅绘制，不合并播放音符。`,
        extraArgs: "label" as const,
        args: [{
            name: "height",
            namedOnly: true,
            description: "弧顶高出较高端点的距离；非正数按跨度自动缩放，跨行时各段统一为 0.45em",
            type: "length" as const,
            default: { px: 0, em: 0 },
        }, {
            name: "level",
            namedOnly: true,
            description: "同行同轨连续端点高差不超过此值时拉平到最高端点；0.23em 恰为一个八度点，非正数关闭",
            type: "length" as const,
            default: { px: 0, em: 0 },
        }]
    };

    static override deSugarAtom = deSugarTieAtom;

    endPoints: ASTFunctionNode[] = [];
    readonly height: number;
    readonly level: number;

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        // 命名选项统一解析默认值，位置参数仍全部作为端点
        [this.height, this.level] = resolveTieOptions(args, ctx, sourceSpan);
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
            .filter((temporal): temporal is TemporalNodeBase => !!temporal?.visual);

        if (endPoints.length < 2) {
            ctx.diagnostics.push(Diagnostic.warning.UnresolvedEndpoint("tie", this.sourceSpan));
        } else {
            ctx.addAttachment(new TieLayoutAttachment(endPoints, this.height, this.level, this.sourceSpan));
        }
        return [];
    }

    override toString(source: string) {
        const labels = this.endPoints.map(endpoint => endpoint.label);
        if (labels.some(label => label === undefined)) return source.slice(this.sourceSpan.start, this.sourceSpan.end);
        return `@tie(${labels.join(", ")}, height=${this.height}px, level=${this.level}px)`;
    }
}

TieNode satisfies ASTFunctionClass;

export function resolveTieOptions(args: FunctionArgs, ctx: ParserContext, span: SourceSpan): [number, number] {
    return (argValues(TieNode.def, args, ctx, "tie", span) as LengthValue[])
        .map(length => Math.max(0, ctx.length2px(length))) as [number, number];
}

interface TieSegment extends Rect {
    commands: PathCommand[];
}

/**
 * 端点上方的纯留白：实现 tie 的避让效果，且 box 会忽略纯留白
 * 横排前跨度未知，按参考跨度估算弧线经过主体边缘时的高度；同一端点上的各条连音线共用一份，取最高
 */
function reserveTieClearance(host: LayoutHost, peak: number) {
    const { box, ports } = host;
    const size = sizeOf(host.node);
    const left = ports["body.left"]?.x ?? 0;
    const right = ports["body.right"]?.x ?? box.w;
    const halfWidth = Math.max(0, box.anchor - left, right - box.anchor);
    const refSpan = size * AUTO_HALF_SPAN_RATIO;
    const u = Math.min(0.5, halfWidth / refSpan);
    const a = arcHandleRun(refSpan, size) / refSpan;
    let lo = 0, hi = 0.5;
    for (let i = 0; i < 12; i++) {
        const t = (lo + hi) * 0.5;
        const x = t * (3 * a + t * (3 - 9 * a + t * (6 * a - 2)));
        if (x < u) lo = t; else hi = t;
    }
    const t = (lo + hi) * 0.5;
    const height = size * 0.1 + 4 * t * (1 - t) * peak;
    const content = getLayoutBounds(host, true);
    reserveHost(host, { top: box.y + box.visualAxis - content.y + height });
}

export class TieLayoutAttachment implements LayoutAttachment, PlaybackRelation {
    readonly kind = "tie";
    layer = "foreground" as const;
    private readonly size: number;
    /** 弧带中部厚度；两端收尖到 0。端点字号不随布局变化，可以一次算定 */
    private readonly thickness: number;
    /** 端点留空的弧高；跨轨弧线必然穿过两轨之间，加高留空只会撑开轨距，因此只有同轨连音线按显式弧高留空 */
    private readonly clearance: number;

    constructor(
        readonly endPoints: TemporalNodeBase[],
        private readonly height: number,
        private readonly level: number,
        readonly sourceSpan: SourceSpan,
    ) {
        for (const endpoint of endPoints as TieEndpoint[]) endpoint[TIE_ENDPOINT] = true;
        this.clearance = endPoints.every(endpoint => endpoint.track === endPoints[0].track) ? height : 0;
        this.size = Math.max(...endPoints.map(sizeOf));
        this.thickness = Math.max(1.2, this.size * THICKNESS_RATIO);
    }

    reserve(host: LayoutHost) {
        const size = sizeOf(host.node);
        reserveTieClearance(host, this.clearance || autoTieHeight(size * AUTO_HALF_SPAN_RATIO, size));
    }


    /** 端点所在的谱面行，以及各行上经过的弧（i 表示第 i - 1 与第 i 个端点之间）；行划分之后不再变。缺省读集与各段所在的轨一致 */
    private spansOf({ lineOf, scratch }: LayoutContext) {
        return scratch(this, () => {
            const lines = this.endPoints.map(lineOf);
            const arcs = new Map<number, number[]>();
            for (let i = 1; i < lines.length; i++) {
                for (let line = Math.min(lines[i - 1], lines[i]); line <= Math.max(lines[i - 1], lines[i]); line++) {
                    const list = arcs.get(line);
                    if (list) list.push(i);
                    else arcs.set(line, [i]);
                }
            }
            return { lines, arcs };
        });
    }

    /**
     * 为同轨、同音且时间相接的逻辑音段建立连接，各次反复及各段装饰保持独立
     * 此时只匹配来源和逻辑音高，实际子音是否能合并由声音展开后的核心处理
     */
    applyPlayback(context: PlaybackRelationContext) {
        // 整体端点可能包含和弦多个成员或多遍访问，每个首段分别寻找自己的连接链。
        for (const head of endpointNotes(context, this.endPoints[0])) {
            let previous = head;
            // 按显式端点顺序延续；某一端点没有相接音段就停止，不能跨过缺口连接。
            for (let index = 1; index < this.endPoints.length; index++) {
                // connect 同时认领候选：配对冲突时继续找其他成员，重复声明可复用原配对。
                const next = endpointNotes(context, this.endPoints[index]).find(note => note !== previous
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
        const { lines, arcs } = this.spansOf(context);
        const ports = this.levelPorts(context, lines);
        const segments = this.createSegments(context, arcs.get(context.line) ?? [], lines, ports);
        return {
            // 跨轨的弧在两轨的公共框架里测量，此时内部的轨距已定，弧带只撑开整体外沿
            regions: segments.map(({ commands, ...region }) => region),
            paint(painter: Painter) {
                for (const segment of segments) {
                    // 弧带本身就是闭合轮廓，直接填充就能得到两端收尖、中部较粗的乐谱弧线
                    painter.drawPath(segment.commands, { fill: "#000" });
                }
            },
        };
    }

    private tiePort(host: LayoutHost): LayoutPoint {
        const port = host.ports["tie.top"];
        if (port) return { x: host.box.x + port.x, y: host.box.y + port.y };
        return { x: host.box.x + host.box.anchor, y: getLayoutBounds(host, true).y };
    }

    /**
     * 本行端点的连音线端口，按端点下标稀疏索引
     * 同行同轨的连续端点整段比较，高差不超过 level 时统一抬到最高端点，共用端点在两侧弧线上因此同高
     */
    private levelPorts(context: AttachmentLayoutContext, lines: readonly number[]) {
        const ports: LayoutPoint[] = [];
        for (let k = 0; k < lines.length; k++) if (lines[k] === context.line) ports[k] = this.tiePort(context.hostOf(this.endPoints[k]));
        if (this.level <= 0) return ports;
        for (let start = ports.findIndex(Boolean), end; start >= 0 && start < ports.length; start = end) {
            const { track } = this.endPoints[start];
            for (end = start + 1; ports[end] && this.endPoints[end].track === track; end++);
            const ys = ports.slice(start, end).map(port => port.y);
            const top = Math.min(...ys);
            // 阈值常取恰等于一个八度点高差的 0.23em，比较时留浮点容差
            if (Math.max(...ys) - top <= this.level + 1e-6) for (let k = start; k < end; k++) ports[k] = { x: ports[k].x, y: top };
            while (end < ports.length && !ports[end]) end++;
        }
        return ports;
    }

    /** 本行上的各段：同行弧线，或跨行的首段、中间行的水平段与末段 */
    private createSegments(context: AttachmentLayoutContext, arcs: readonly number[], lines: readonly number[], ports: readonly LayoutPoint[]) {
        const { line } = context;
        const segments: TieSegment[] = [];
        for (const i of arcs) {
            // 标签书写顺序不保证时间顺序，先按谱面行升序规范化
            const [a, b] = lines[i - 1] > lines[i] ? [i, i - 1] : [i - 1, i];
            const startNode = this.endPoints[a];
            const endNode = this.endPoints[b];
            const first = lines[a], last = lines[b];

            if (first === last) {
                segments.push(this.arcSegment(ports[a], ports[b]));
                continue;
            }

            const height = this.height > 0 ? this.height : this.size * CROSS_LINE_HEIGHT_RATIO;
            if (line === first) {
                // 首行先起弧，再沿水平段延伸到当前谱面行最右侧
                segments.push(this.openingSegment(ports[a], context.lineSpan(line, startNode.track).right, height));
            } else if (line === last) {
                // 跳过声部名、大括号等位于端点列之前的系统前缀，再落弧到终点
                segments.push(this.closingSegment(context.lineSpan(line, endNode.track).left, ports[b], height));
            } else {
                // 中间行可能没有任何可见对象，仍然在起点轨的行上补一段水平线；极矮高度也不让带身扎进下方内容
                const track = startNode.track;
                const span = context.lineSpan(line, track);
                segments.push(this.horizontalSegment(span.left, span.right, hostsTop(context, track, span) - Math.max(height, this.thickness)));
            }
        }
        return segments;
    }

    private resolveHeight(span: number) {
        if (this.height > 0) return this.height;
        return autoTieHeight(span, this.size);
    }

    /** 一条三次贝塞尔的外缘配上反向内缘，得到两端收尖、中部最厚的乐谱弧线；弧高从较高端点量起 */
    private arcSegment(start: LayoutPoint, end: LayoutPoint) {
        if (start.x > end.x) [start, end] = [end, start];

        const span = end.x - start.x;
        const run = arcHandleRun(span, this.size);
        const leftX = start.x + run;
        const rightX = end.x - run;
        const height = this.resolveHeight(span);
        const drop = Math.abs(end.y - start.y);
        const lift = cubicLift(height, drop);
        const inner = cubicLift(height - this.thickness, drop);

        const commands: PathCommand[] = [
            { op: "M", x: start.x, y: start.y },
            { op: "C", cx1: leftX, cy1: start.y - lift, cx2: rightX, cy2: end.y - lift, x: end.x, y: end.y },
            { op: "C", cx1: rightX, cy1: end.y - inner, cx2: leftX, cy2: start.y - inner, x: start.x, y: start.y },
            { op: "Z" },
        ];

        return makeSegment(commands);
    }

    /** 跨行首段：从端点起弧，随后水平延伸到右边界 */
    private openingSegment(start: LayoutPoint, right: number, height: number) {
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
        ]);
    }

    /** 跨行末段：从左边界水平进入，最后落弧到端点 */
    private closingSegment(left: number, end: LayoutPoint, height: number) {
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
        ]);
    }

    private horizontalSegment(left: number, right: number, y: number) {
        return makeSegment([
            { op: "M", x: left, y },
            { op: "L", x: right, y },
            { op: "L", x: right, y: y + this.thickness },
            { op: "L", x: left, y: y + this.thickness },
            { op: "Z" },
        ]);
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

function makeSegment(commands: PathCommand[]): TieSegment {
    return { commands, ...pathBounds(commands) };
}