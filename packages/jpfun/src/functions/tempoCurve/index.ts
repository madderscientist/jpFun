import { Diagnostic, ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import { reserveSpan } from "../../layout/horizontal.js";
import type { AttachmentLayoutContext, LayoutAttachment, LayoutContext, LineView } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { Track } from "../../lowering/track.js";
import { quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import type { Clock, PlaybackSetup, PlaybackState } from "../../playback/types.js";
import { nextIndex } from "../../playback/timeline.js";
import { paintRichLine, parseRichText, prepareRichLine, type PreparedRichLine } from "../../render/text.js";
import type { Painter } from "../../render/types.js";
import {
    ASTFunctionNode, type ASTFunctionClass, type ASTNodeBase, type FunctionArgs, type FunctionDef,
    type ParserContext, type SourceSpan,
} from "../ASTtypes.js";
import type { TemporalNodeBase } from "../temporal.js";

const presets = new Map([
    ["rit", -20], ["ritardando", -20], ["rall", -20], ["rallentando", -20], ["渐慢", -20],
    ["accel", 20], ["accelerando", 20], ["string", 20], ["stringendo", 20], ["渐快", 20],
    ["poco rit", -10], ["稍渐慢", -10], ["molto rit", -40],
    ["poco accel", 10], ["稍渐快", 10], ["molto accel", 40],
]);

/** 从纯文本速度术语读取默认 BPM 增量，未知术语只显示文字 */
export function tempoCurveDelta(text: string) {
    return presets.get(text.trim().toLowerCase().replace(/\.$/, "")) ?? 0;
}

export class TempoCurveNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["tempoCurve"],
        description: "渐慢、渐快与多点速度曲线",
        details: `\
~~~jpfun
1@a 2 3 4 | 5@b
@tempoCurve(a, b, "rit.", -2, -6, -12, -20)
~~~
额外位置参数是相对起始速度的 BPM 偏移量，按时值等分区间，分段线性变化，终点后保持。
省略数字时按文字推断（rit. 减 20，accel. 加 20），未知文字或显式填 0 只绘制。空文字只改变播放。`,
        args: [
            { name: "from", type: "label", default: null, description: "起点标签" },
            { name: "to", type: "label", default: null, description: "终点标签" },
            { name: "text", type: "string", default: "", description: "虚线前的文字，续行自动加括号" },
        ],
        extraArgs: "number",
    };

    readonly from: ASTFunctionNode;
    readonly to: ASTFunctionNode;
    readonly text: string;
    readonly deltas: readonly number[];
    readonly size: number;
    readonly font: string;

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        [this.from, this.to, this.text] = this.getArgValue(args, ctx) as [ASTFunctionNode, ASTFunctionNode, string];
        const deltas: number[] = [];
        for (const [key, value] of args) {
            if (typeof key === "number" && key >= 3) deltas.push(value as number);
        }
        this.deltas = deltas;
        this.size = ctx.variables.fontsize;
        this.font = ctx.variables.font;
    }

    override loweringEnter(ctx: LoweringContext, track: Track) {
        const from = ctx.getTemporalNodes(this.from).at(0)?.rootHost;
        const to = ctx.getTemporalNodes(this.to).at(-1)?.rootHost;
        if (!from?.visual || !to?.visual) {
            ctx.diagnostics.push(Diagnostic.warning.UnresolvedEndpoint(this.callName, this.sourceSpan));
            return [];
        }
        if (from.track !== to.track) {
            throw new ErrorDiagnostic("E_TEMPO_CURVE_CROSS_TRACK", "@tempoCurve 的两个端点必须位于同一音轨", this.sourceSpan);
        }
        const endPoints: [TemporalNodeBase, TemporalNodeBase] = [from, to];
        const playbackSetup: PlaybackSetup = (_, time) => {
            const deltas = this.deltas.length ? this.deltas : [defaultDelta(this.text)];
            if (deltas.some(delta => delta !== 0)) {
                const [start, end] = endPoints;
                time.edit(start.t, state => this.write(state, end, deltas, time.diagnostics), this.sourceSpan);
            }
        };
        ctx.addAttachment(this.text
            ? new TempoCurve(this, track, endPoints, playbackSetup)
            : { sourceSpan: this.sourceSpan, playbackSetup });
        ctx.deferFinalize(() => {
            const order = from.t.compare(to.t);
            if (!order) throw new ErrorDiagnostic("E_TEMPO_CURVE_ZERO_SPAN", "@tempoCurve 的端点必须位于不同时间", this.sourceSpan);
            if (order > 0) endPoints.reverse();
        });
        return [];
    }

    private write(state: PlaybackState, end: TemporalNodeBase, deltas: readonly number[], diagnostics: Diagnostic[]) {
        const at = state.time;
        const points = state.timeline.bpm;
        const next = nextIndex(points, at);
        // 即使当前段是恒速，同一次编辑还有后续折点就仍在曲线内
        if (typeof points[next - 1]?.value === "function" || points[next]?.continuation) {
            diagnostics.push(new WarningDiagnostic("W_TEMPO_CURVE_OVERLAP", "速度曲线重叠，忽略后一条的播放效果", this.sourceSpan));
            return;
        }
        const base = state.bpm;
        const targets = deltas.map(delta => base + delta);
        if (targets.some(bpm => !Number.isFinite(bpm) || bpm <= 0)) {
            diagnostics.push(new WarningDiagnostic("W_TEMPO_CURVE_INVALID", "控制点速度必须为正数，忽略此曲线的播放效果", this.sourceSpan));
            return;
        }
        const step = end.t.clone().sub(at).div(targets.length);
        let bpm = base;
        for (const target of targets) {
            state.stateAt(at).bpm = linear(bpm, target, step.toNumber());
            at.add(step);
            bpm = target;
        }
        state.stateAt(at).bpm = bpm;
    }

    override toString(source: string) {
        const name = (node: ASTFunctionNode) => node.label ?? node.toString(source);
        return `@tempoCurve(${[name(this.from), name(this.to), quoteSourceString(this.text), ...this.deltas].join(", ")})`;
    }
}

TempoCurveNode satisfies ASTFunctionClass;

function defaultDelta(text: string) {
    const plain = parseRichText(text).flat().map(run => run.text).join("");
    return tempoCurveDelta(plain);
}

/** 每段的 BPM 对记谱 QN 线性变化。接近匀速时 log1p 可保留微小的变化量 */
function linear(start: number, end: number, length: number): Clock | number {
    if (start === end) return start;
    const slope = (end - start) / length;
    return qn => ({
        bpm: start + slope * qn,
        seconds: 60 * Math.log1p(slope * qn / start) / slope,
    });
}

class TempoCurve implements LayoutAttachment {
    readonly kind = "tempoCurve";
    readonly layer = "foreground" as const;

    constructor(
        readonly ast: TempoCurveNode,
        private readonly sourceTrack: Track,
        readonly endPoints: readonly [TemporalNodeBase, TemporalNodeBase],
        readonly playbackSetup: PlaybackSetup,
    ) {}

    get sourceSpan() { return this.ast.sourceSpan; }
    private get size() { return this.ast.size * this.sourceTrack.scale; }

    private label(context: LayoutContext, first: boolean) {
        const { font, text } = this.ast;
        const labels = context.scratch<PreparedRichLine[]>(this, () => []);
        return labels[first ? 0 : 1] ??= prepareRichLine(first ? text : `(${text})`, {
            fontSize: this.size * 0.8, fontFamily: font, fontWeight: "bold", fill: "#000",
        }, context.textMeasurer);
    }

    prepareHorizontal(lines: readonly LineView[], context: LayoutContext) {
        const [head, tail] = this.endPoints;
        const line = lines[context.lineOf(head)];
        if (!line || line.columnOf(head) < 0) return;
        const from = context.hostOf(head);
        const to = line.columnOf(tail) >= 0 ? context.hostOf(tail) : line.trackRuns.get(head.track)?.at(-1);
        if (!to) return;
        reserveSpan(line, head, to.node, {
            left: from.box.anchor - (from.ports["body.left"]?.x ?? 0),
            right: (to.ports["body.right"]?.x ?? to.box.w) - to.box.anchor,
            width: this.label(context, true).w,
        });
    }

    createGeometry(context: AttachmentLayoutContext) {
        const { line } = context;
        const [head, tail] = this.endPoints;
        const { track } = head;
        const { size } = this;
        const first = line === context.lineOf(head);
        const last = line === context.lineOf(tail);
        const span = context.lineSpan(line, track);
        const from = context.hostOf(head);
        const to = context.hostOf(tail);
        const left = first ? from.box.x + (from.ports["body.left"]?.x ?? 0) : span.left;
        const right = last ? to.box.x + (to.ports["body.right"]?.x ?? to.box.w) : span.right;
        const label = this.label(context, first);
        const width = Math.max(label.w, right - left);
        const top = context.getRangeExtents({ left, right: left + width }, track)?.top ?? context.getVisualAxis(track);
        const y = top - size * 0.2 - label.h;
        const baseline = y + label.baseline;
        return {
            regions: [{ x: left, y, w: width, h: label.h }],
            paint(painter: Painter) {
                paintRichLine(painter, label, left, baseline);
                const style = { stroke: "#000", strokeWidth: Math.max(0.75, size * 0.045) };
                const dash = size * 0.3;
                for (let x = left + label.w + size * 0.16; x + dash <= right; x += size * 0.72) {
                    painter.drawLine(x, baseline, x + dash, baseline, style);
                }
            },
        };
    }
}
