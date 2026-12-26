import { Diagnostic, ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import type { Fraction } from "../../fraction.js";
import { resolveRange } from "../../layout/range.js";
import type { AttachmentLayoutContext, LayoutAttachment } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import { boundaryIndex } from "../../lowering/search.js";
import type { Track } from "../../lowering/track.js";
import type { PlaybackSetup, PlaybackState } from "../../playback/types.js";
import type { Painter } from "../../render/types.js";
import { nextIndex } from "../../playback/timeline.js";
import { dynamicMarkVelocity } from "../symbol/symbols/dynamics.js";
import { sizeOf, type TemporalNodeBase } from "../temporal.js";
import {
    ASTFunctionNode,
    type ASTFunctionClass, type FunctionDef,
    type ASTNodeBase,
    type FunctionArgs,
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
        while (ramps.at(-1)?.fromHost.t.equals(from)) {
            const { toHost, dv } = ramps.pop()!;
            const to = toHost.t;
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
        // 倚音序列等局部时间轴上的渐变会投影到同一宿主时刻，只绘制
        if (!(item instanceof DynAttachment) || item.fromHost.rootHost.t.equals(item.toHost.rootHost.t)) continue;
        const lane = tracks.get(item.track);
        if (lane) lane.ramps.push(item);
        else tracks.set(item.track, { ramps: [item] });
    }

    // 同刻的最后一个成员确定初值，往前遇到的第一个固定记号作为下一组的目标
    for (const { ramps } of tracks.values()) ramps.sort((a, b) => a.fromHost.t.compare(b.fromHost.t));
    for (let i = result.timeOrder.length - 1; i >= 0; i--) {
        const node = result.timeOrder[i];
        const { track, t } = node.rootHost;
        const lane = tracks.get(track);
        if (!lane?.ramps.length) continue;
        if (lane.ramps.at(-1)!.fromHost.t.equals(t)) {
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

同轨的渐变可以叠加。中途写入力度记号会结束此前的所有渐变和保持值。起点之后的第一个力度记号恰在终点时，以该记号为目标，\`dv\` 只决定楔形方向。

渐变从起点处本轨的力度出发，休止期间也随时间推进。端点也可标在增时线上，延续的音符保持起音时的力度。`,
        args: [
            { name: "from", description: "渐变起点的标签", type: "label" as const, default: null },
            { name: "to", description: "渐变终点的标签", type: "label" as const, default: null },
            { name: "dv", description: "力度变化量，正数渐强，负数渐弱", type: "number" as const, default: null },
        ],
    };

    readonly from: ASTFunctionNode;
    readonly to: ASTFunctionNode;
    readonly dv: number;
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
        const attachment = order > 0 ? new DynAttachment(this, track, to, from) : new DynAttachment(this, track, from, to);
        ctx.addAttachment(attachment);
        if (order === 0) ctx.deferFinalize(() => attachment.orient());
        return [];
    }

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        const [from, to, inputDv] = this.getArgValue(args, ctx) as [ASTFunctionNode, ASTFunctionNode, number];
        let dv = inputDv;
        if (!Number.isFinite(dv) || dv === 0) {
            throw new ErrorDiagnostic(
                "E_DYN_INVALID_DELTA",
                "@dyn 的 dv 必须是非零有限数",
                span,
            );
        }
        dv = Math.max(-127, Math.min(127, dv));
        if (dv !== inputDv) {
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_DYN_DELTA_CLAMPED",
                "@dyn 的 dv 必须在 -127 到 127 之间，已被限制为 {dv}",
                span,
                { dv },
            ));
        }
        this.from = from;
        this.to = to;
        this.dv = dv;
        this.size = ctx.variables.fontsize;
    }

    override toString(source: string) {
        const name = (node: ASTFunctionNode) => node.label ?? node.toString(source);
        return `@dyn(${name(this.from)}, ${name(this.to)}, ${this.dv})`;
    }
}

DynNode satisfies ASTFunctionClass;

class DynAttachment implements LayoutAttachment {
    readonly kind = "dyn";
    readonly layer = "foreground" as const;
    readonly playbackSetup = prepareDynamics;

    constructor(
        private readonly ast: DynNode,
        private readonly sourceTrack: Track,
        public fromHost: TemporalNodeBase,
        public toHost: TemporalNodeBase,
    ) {}

    /** lowering 时两端同刻，方向要等时间固化后才能确定 */
    orient() {
        const cmp = this.fromHost.rootHost.t.compare(this.toHost.rootHost.t);
        if (cmp === 0) {
            throw new ErrorDiagnostic("E_DYN_ZERO_SPAN", "@dyn 的两个端点必须位于不同时间", this.sourceSpan);
        }
        if (cmp > 0) [this.fromHost, this.toHost] = [this.toHost, this.fromHost];
    }

    get sourceSpan() { return this.ast.sourceSpan; }
    get endPoints() { return [this.fromHost, this.toHost] as const; }
    get dv() { return this.ast.dv; }
    get track() { return this.fromHost.track; }


    /** 本段在谱面行 line 上的横向范围；行首段允许左边超出一点 */
    private rangeOf(context: AttachmentLayoutContext, line: number, size: number) {
        const to = line === context.lineOf(this.toHost) ? context.hostOf(this.toHost).box : undefined;
        const span = context.lineSpan(line, this.track);
        return {
            startX: line === context.lineOf(this.fromHost) ? context.hostOf(this.fromHost).box.x : span.left - size / 4,
            endX: to ? to.x + to.w : span.right,
        };
    }

    /**
     * 开口按各行的横向长度连续变化：按布局位置一次算出各段在全长上的起止比例与字号，后置平移只移动各段自己的端点
     * 只画本轨所在行在范围内有主体的谱面行，字号取这些主体中最大的
     */
    private progress(context: AttachmentLayoutContext) {
        return context.scratch(this, () => {
            const fromLine = context.lineOf(this.fromHost);
            const toLine = context.lineOf(this.toHost);
            const lines: number[] = [];
            let size = this.ast.size * this.sourceTrack.scale;
            for (let at = fromLine; at <= toLine; at++) {
                const view = context.lines[at];
                const row = context.rowOf(this.track, at);
                const { start, end } = resolveRange(view, context.lineOf, this.endPoints);
                let empty = true;
                for (let column = start; column <= end; column++) {
                    for (const host of view.columns[column]) {
                        if (context.rowOf(host.node.track, at) !== row) continue;
                        empty = false;
                        size = Math.max(size, sizeOf(host.node));
                    }
                }
                if (!empty) lines.push(at);
            }
            const widths = lines.map(line => {
                const { startX, endX } = this.rangeOf(context, line, size);
                return Math.abs(endX - startX);
            });
            const total = widths.reduce((sum, width) => sum + width, 0);
            const ratios = new Map<number, readonly [start: number, end: number]>();
            let covered = 0;
            lines.forEach((line, index) => {
                if (widths[index]) ratios.set(line, [covered / total, (covered += widths[index]) / total]);
            });
            return { size, ratios };
        });
    }

    createGeometry(context: AttachmentLayoutContext) {
        const { size, ratios } = this.progress(context);
        const ratio = ratios.get(context.line);
        if (!ratio) return { regions: [], paint() {} };
        const { startX, endX } = this.rangeOf(context, context.line, size);
        const strokeWidth = Math.max(0.75, size * 0.035);
        const halfStroke = strokeWidth / 2;
        const aperture = size * 0.4;    // 最终开口高度
        const [startOpen, endOpen] = ratio.map(at => aperture * (this.dv > 0 ? at : 1 - at));
        const hostTop = context.getRangeExtents(this.endPoints, this.track)?.top ?? context.getVisualAxis(this.track);
        const lineY = hostTop - size * 0.62;
        return {
            regions: [{
                x: Math.min(startX, endX) - halfStroke,
                y: lineY - Math.max(startOpen, endOpen) / 2 - halfStroke,
                w: Math.abs(endX - startX) + strokeWidth,
                h: Math.max(startOpen, endOpen) + strokeWidth,
            }],
            paint(painter: Painter) {
                const style = { stroke: "#000", strokeWidth };
                painter.drawLine(startX, lineY - startOpen / 2, endX, lineY - endOpen / 2, style);
                painter.drawLine(startX, lineY + startOpen / 2, endX, lineY + endOpen / 2, style);
            },
        };
    }
}
