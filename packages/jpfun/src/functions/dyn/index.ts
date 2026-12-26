import { Diagnostic, ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import type { Fraction } from "../../fraction.js";
import { resolveRange } from "../../layout/range.js";
import type { AttachmentLayoutContext, LayoutAttachment, LayoutRange } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import { boundaryIndex } from "../../lowering/search.js";
import type { Track } from "../../lowering/track.js";
import type { PlaybackSetup, PlaybackState } from "../../playback/types.js";
import type { Painter } from "../../render/types.js";
import { nextIndex } from "../../playback/timeline.js";
import { dynamicMarkVelocity } from "../symbol/symbols/dynamics.js";
import type { TemporalNodeBase } from "../temporal.js";
import {
    ASTFunctionNode,
    type ASTFunctionClass, type FunctionDef,
    type ASTNodeBase,
    type FunctionArgs,
    type LengthValue,
    type ParserContext,
    type SourceSpan,
} from "../ASTtypes.js";

interface VelocityPoint {
    at: Fraction;
    offset: number;
    slope: number;
}

const clampVelocity = (velocity: number) => Math.max(1, Math.min(127, velocity));

function offsetAt(point: VelocityPoint | undefined, time: Fraction) {
    return point ? point.offset + point.slope * time.clone().sub(point.at).toNumber() : 0;
}

/** 同轨两个力度记号之间的渐变共用一次斜率排序 */
function rampGroup(mark?: { at: Fraction; value: number }) {
    const changes: { at: Fraction; from: Fraction; delta: number }[] = [];
    let active: ((time: Fraction) => number) | undefined;
    let targetFrom: Fraction | undefined;
    let offset = 0;

    // 倒序登记，累计每个起点之后的普通渐变在目标处贡献的力度
    function schedule(from: Fraction, ramps: DynAttachment[]) {
        while (ramps.at(-1)?.endPoints[0].t.equals(from)) {
            const { endPoints, ast } = ramps.pop()!;
            const to = endPoints[1].t;
            const dv = ast.dv;
            if (mark?.at.equals(to)) targetFrom = from;
            else {
                const slope = dv / to.clone().sub(from).toNumber();
                changes.push({ at: from, from, delta: slope }, { at: to, from, delta: -slope });
                if (mark) offset += to.compare(mark.at) < 0 ? dv : slope * mark.at.clone().sub(from).toNumber();
            }
        }

        const target = targetFrom && { from: targetFrom, offset };
        return (state: PlaybackState) => {
            if (!active) changes.sort((a, b) => a.at.compare(b.at));
            // 组内共用一条曲线，插件接管后才从下一起点重开
            const points = state.timeline.velocity;
            if (!active || points[nextIndex(points, state.time) - 1]?.value !== active) {
                active = curve(from, state.velocity, target);
            }
            state.velocity = active;
        };
    }

    function curve(start: Fraction, initial: number, target?: { from: Fraction; offset: number }) {
        let next = boundaryIndex(changes, change => change.at.compare(start) < 0);
        const points: VelocityPoint[] = [];
        // 从最早的目标渐变起点补差一次，独立于音符采样密度
        const slope = target && mark
            ? (mark.value - clampVelocity(initial + target.offset)) / mark.at.clone().sub(target.from).toNumber()
            : 0;
        return (time: Fraction) => {
            // 只累计读到的部分，已求出的折点支持回查
            while (next < changes.length && changes[next].at.compare(time) <= 0) {
                const { at, from, delta } = changes[next++];
                if (from.compare(start) < 0) continue;
                const last = points.at(-1);
                points.push({ at, offset: offsetAt(last, at), slope: (last?.slope ?? 0) + delta });
            }
            const point = points[nextIndex(points, time) - 1];
            const velocity = clampVelocity(initial + offsetAt(point, time));
            // 终点同刻先于记号取样的成员仍读原力度
            if (!target || !mark || time.compare(target.from) <= 0 || time.compare(mark.at) >= 0) return velocity;
            return clampVelocity(velocity + slope * time.clone().sub(target.from).toNumber());
        };
    }
    return { at: mark?.at, schedule };
}

const prepareDynamics: PlaybackSetup = (result, time) => {
    interface TrackRamps {
        ramps: DynAttachment[];
        group?: ReturnType<typeof rampGroup>;
    }
    const tracks = new Map<Track, TrackRamps>();
    for (const item of result.attachments) {
        if (!(item instanceof DynAttachment)) continue;
        const [from, to] = item.endPoints;
        // 倚音序列等局部时间轴上的渐变会投影到同一宿主时刻，只绘制
        if (from.rootHost.t.equals(to.rootHost.t)) continue;
        const lane = tracks.get(from.track);
        if (lane) lane.ramps.push(item);
        else tracks.set(from.track, { ramps: [item] });
    }

    // 同刻的最后一个成员确定初值，往前遇到的第一个固定记号作为下一组的目标
    for (const { ramps } of tracks.values()) ramps.sort((a, b) => a.endPoints[0].t.compare(b.endPoints[0].t));
    for (let i = result.timeOrder.length - 1; i >= 0; i--) {
        const node = result.timeOrder[i];
        const { track, t } = node.rootHost;
        const lane = tracks.get(track);
        if (!lane?.ramps.length) continue;
        if (lane.ramps.at(-1)!.endPoints[0].t.equals(t)) {
            lane.group ??= rampGroup();
            time.edit(node, lane.group.schedule(t, lane.ramps));
        }
        const value = dynamicMarkVelocity(node);
        if (value !== undefined && !lane.group?.at?.equals(t)) lane.group = rampGroup({ at: t, value });
    }
};

export class DynNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["dyn"],
        description: "渐强渐弱",
        details: `\
~~~jpfun
1 ^ $p 2@a 3 4@b
@dyn(a, b, 24)
~~~
端点须位于同一音轨、不同时间。力度增量沿区间线性变化，终点后保持。本例从 \`a\` 到 \`b\` 渐强，终点增加 24 的力度。

楔形默认在下方，\`side=up\` 改放上方。\`left\`、\`right\` 调整首尾的绘制与避让范围，不改变播放区间。

同轨的渐变可以叠加。中途写入力度记号会结束此前的所有渐变和保持值。起点之后的第一个力度记号恰在终点时，以该记号为目标，\`dv\` 只决定楔形方向。

渐变从起点处本轨的力度出发，休止期间也随时间推进。端点也可标在增时线上，延续的音符保持起音时的力度。`,
        args: [
            { name: "from", description: "渐变起点的标签", type: "label", default: null },
            { name: "to", description: "渐变终点的标签", type: "label", default: null },
            { name: "dv", description: "力度变化量，正数渐强，负数渐弱", type: "number", default: null },
            { name: "side", description: "楔形位置，down 下方，up 上方", type: "string", default: "down" },
            { name: "left", description: "左端缩进，负值向左延长", type: "length", default: { px: 0, em: 0 } },
            { name: "right", description: "右端缩进，负值向右延长", type: "length", default: { px: 0, em: 0 } },
        ],
    };

    readonly from: ASTFunctionNode;
    readonly to: ASTFunctionNode;
    readonly dv: number;
    readonly side: "up" | "down";
    readonly left: number;
    readonly right: number;
    readonly size: number;

    override loweringEnter(ctx: LoweringContext, track: Track) {
        const from = ctx.getTemporalNodes(this.from).at(0)?.rootHost;
        const to = ctx.getTemporalNodes(this.to).at(-1)?.rootHost;
        if (!from?.visual || !to?.visual) {
            ctx.diagnostics.push(Diagnostic.warning.UnresolvedEndpoint(this.callName, this.sourceSpan));
            return [];
        }
        if (from.track !== to.track) {
            throw new ErrorDiagnostic("E_DYN_CROSS_TRACK", "@dyn 的两个端点必须位于同一音轨", this.sourceSpan);
        }
        // 此时的先后已可信（插入偏移只推后后续列）；同刻端点留到时间固化后再判断
        const order = from.t.compare(to.t);
        const ends: [TemporalNodeBase, TemporalNodeBase] = order > 0 ? [to, from] : [from, to];
        ctx.addAttachment(new DynAttachment(this, track.scale, ends));
        if (order === 0) ctx.deferFinalize(() => {
            const cmp = from.rootHost.t.compare(to.rootHost.t);
            if (cmp === 0) throw new ErrorDiagnostic("E_DYN_ZERO_SPAN", "@dyn 的两个端点必须位于不同时间", this.sourceSpan);
            if (cmp > 0) ends.reverse();
        });
        return [];
    }

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        const [from, to, dv, side, left, right] = this.getArgValue(args, ctx) as [
            ASTFunctionNode, ASTFunctionNode, number, string, LengthValue, LengthValue,
        ];
        if (!Number.isFinite(dv) || dv === 0) {
            throw new ErrorDiagnostic("E_DYN_INVALID_DELTA", "@dyn 的 dv 必须是非零有限数", span);
        }
        this.dv = Math.max(-127, Math.min(127, dv));
        if (this.dv !== dv) {
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_DYN_DELTA_CLAMPED",
                "@dyn 的 dv 必须在 -127 到 127 之间，已被限制为 {dv}",
                span, { dv: this.dv },
            ));
        }
        if (side !== "up" && side !== "down") {
            throw new ErrorDiagnostic("E_DYN_SIDE", "@dyn 的 side 必须是 up 或 down", span);
        }
        this.from = from;
        this.to = to;
        this.side = side;
        this.left = ctx.length2px(left);
        this.right = ctx.length2px(right);
        this.size = ctx.variables.fontsize;
    }

    override toString(source: string) {
        const name = (node: ASTFunctionNode) => node.label ?? node.toString(source);
        return `@dyn(${name(this.from)}, ${name(this.to)}, ${this.dv}, side=${this.side}, left=${this.left}px, right=${this.right}px)`;
    }
}

DynNode satisfies ASTFunctionClass;

class DynAttachment implements LayoutAttachment {
    readonly kind = "dyn";
    readonly layer = "foreground" as const;
    readonly playbackSetup = prepareDynamics;

    constructor(
        readonly ast: DynNode,
        private readonly scale: number,
        readonly endPoints: LayoutRange,
    ) {}

    get sourceSpan() { return this.ast.sourceSpan; }

    /** 只缩进首尾端点，续行仍从行首稍左处开始 */
    private rangeOf({ lineOf, hostOf, lineSpan }: AttachmentLayoutContext, line: number) {
        const { ast, scale } = this;
        const [fromHost, toHost] = this.endPoints;
        const from = line === lineOf(fromHost) ? hostOf(fromHost).box : undefined;
        const to = line === lineOf(toHost) ? hostOf(toHost).box : undefined;
        const span = from && to ? undefined : lineSpan(line, fromHost.track);
        return {
            startX: from ? from.x + ast.left * scale : span!.left - ast.size * scale / 4,
            endX: to ? to.x + to.w - ast.right * scale : span!.right,
        };
    }

    /** 跨行只画本轨所在行有内容的段，合并的声部共用一行 */
    private hasContent({ lines, lineOf, rowOf }: AttachmentLayoutContext, line: number) {
        const view = lines[line];
        const row = rowOf(this.endPoints[0].track, line);
        const { start, end } = resolveRange(view, lineOf, this.endPoints);
        for (let i = start; i <= end; i++) {
            if (view.columns[i].some(host => rowOf(host.node.track, line) === row)) return true;
        }
        return false;
    }

    /** 按缩进后的布局长度分配各行开口，后置平移只移动各段自己的端点 */
    private progress(context: AttachmentLayoutContext) {
        return context.scratch(this, () => {
            const [from, to] = this.endPoints;
            const fromLine = context.lineOf(from);
            const toLine = context.lineOf(to);
            const segments = new Map<number, readonly [start: number, end: number]>();
            let total = 0;
            for (let line = fromLine; line <= toLine; line++) {
                if (!this.hasContent(context, line)) continue;
                const { startX, endX } = this.rangeOf(context, line);
                const width = endX - startX;
                if (width <= 0) continue;
                segments.set(line, [total, total + width]);
                total += width;
            }
            return { segments, total };
        });
    }

    createGeometry(context: AttachmentLayoutContext) {
        const { segments, total } = this.progress(context);
        const segment = segments.get(context.line);
        if (!segment) return { regions: [], paint() {} };
        const { startX, endX } = this.rangeOf(context, context.line);
        const size = this.ast.size * this.scale;
        const strokeWidth = Math.max(1, size * 0.06);
        const halfStroke = strokeWidth / 2;
        const halfOpen = size * 0.45 / 2;
        const [startOpen, endOpen] = segment.map(at => halfOpen * (this.ast.dv > 0 ? at : total - at) / total);
        const reach = Math.max(startOpen, endOpen);
        const left = Math.min(startX, endX) - halfStroke;
        const right = Math.max(startX, endX) + halfStroke;
        const { track } = this.endPoints[0];
        const extent = context.getRangeExtents({ left, right }, track);
        // 缩进后可能只覆盖两个音符之间的空白
        const axis = context.getVisualAxis(track);
        const offset = size * 0.1 + (halfOpen + halfStroke);
        const lineY = this.ast.side === "up"
            ? Math.min(axis - size / 2, extent?.top ?? axis) - offset
            : Math.max(axis + size / 2, extent?.bottom ?? axis) + offset;
        return {
            regions: [{ x: left, y: lineY - reach - halfStroke, w: right - left, h: reach * 2 + strokeWidth }],
            paint(painter: Painter) {
                const style = { stroke: "#000", strokeWidth };
                painter.drawLine(startX, lineY - startOpen, endX, lineY - endOpen, style);
                painter.drawLine(startX, lineY + startOpen, endX, lineY + endOpen, style);
            },
        };
    }
}
