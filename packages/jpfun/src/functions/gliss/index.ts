import { Diagnostic, ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import { padSide, reserveSpan } from "../../layout/horizontal.js";
import { pathBounds } from "../../layout/path.js";
import type { AttachmentLayoutContext, LayoutAttachment, LayoutContext, LineOf, LineView } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringResult } from "../../lowering/types.js";
import type { Painter, PathCommand } from "../../render/types.js";
import {
    ASTFunctionNode, type ASTFunctionClass, type FunctionDef, type ASTNodeBase, type FunctionArgs,
    type ParserContext, type SourceSpan,
} from "../ASTtypes.js";
import { sizeOf, type TemporalNodeBase } from "../temporal.js";

// gliss 判断音高的准则是 resolvedMidi 属性
function findPitchNode(
    columns: readonly (readonly TemporalNodeBase[])[],
    node: TemporalNodeBase,
    host: TemporalNodeBase,
) {
    const check = (item?: TemporalNodeBase) =>
        typeof (item as { resolvedMidi?: unknown })?.resolvedMidi === "number"
            ? item as TemporalNodeBase & { resolvedMidi: number }
            : undefined;
    if ("resolvedMidi" in node) return check(node);
    for (let i = columns.findIndex(col => col.includes(host)) - 1; i >= 0; i--) {
        const previous = columns[i].find(item => item.track === host.track && "resolvedMidi" in item);
        if (previous) return check(previous);
    }
}

export class GlissNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["gliss"],
        description: "滑音连线",
        details: `\
~~~jpfun
1 -@a 5@b @gliss(a, b)
~~~
若附属对象无音高，将使用前面最近的同轨有音高对象的音高；播放时从起点音段按半音阶离散过渡至终点音高。`,
        args: [
            { type: "label" as const, default: null, description: "一个端点的标签，先后按谱面时间确定" },
            { type: "label" as const, default: null, description: "另一个端点的标签" },
        ],
    };

    readonly from: ASTFunctionNode;
    readonly to: ASTFunctionNode;

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        [this.from, this.to] = this.getArgValue(args, ctx) as [ASTFunctionNode, ASTFunctionNode];
    }

    override loweringEnter(ctx: LoweringContext) {
        const from = ctx.getTemporalNodes(this.from).at(-1);
        const to = ctx.getTemporalNodes(this.to).at(-1);
        if (!from?.visual || !to?.visual) {
            ctx.diagnostics.push(Diagnostic.warning.UnresolvedEndpoint("gliss", this.sourceSpan));
            return [];
        }
        const attachment = new GlissAttachment(from, to, this.sourceSpan);
        ctx.addAttachment(attachment);
        ctx.deferFinalize(result => attachment.finalize(result), 1);
        return [];
    }

    override toString(source: string) {
        const from = this.from instanceof ASTFunctionNode ? this.from.label : undefined;
        const to = this.to instanceof ASTFunctionNode ? this.to.label : undefined;
        return from && to ? `@gliss(${from}, ${to})` : source.slice(this.sourceSpan.start, this.sourceSpan.end);
    }
}

GlissNode satisfies ASTFunctionClass;

/** 折叠成员不占外层列时以可见的折叠宿主代替；不给 line 时直接取最外层可见宿主 */
function columnNode(node: TemporalNodeBase, line?: LineView) {
    while (node.foldedInto?.visual && (!line || line.columnOf(node) < 0)) node = node.foldedInto;
    return node;
}

class GlissAttachment implements LayoutAttachment {
    readonly kind = "gliss";
    readonly layer = "foreground" as const;
    endPoints: [TemporalNodeBase, TemporalNodeBase];
    private direction: number | undefined;

    constructor(
        from: TemporalNodeBase,
        to: TemporalNodeBase,
        readonly sourceSpan: SourceSpan,
    ) {
        this.endPoints = [from, to];
    }

    finalize({ columns, diagnostics }: LoweringResult) {
        const [a, b] = this.endPoints;
        let fromHost = columnNode(a);
        let toHost = columnNode(b);
        if (fromHost.t.equals(toHost.t)) {
            throw new ErrorDiagnostic("E_GLISS_ORDER", "@gliss 两个端点不能位于同一时刻", this.sourceSpan);
        }
        if (fromHost.t.compare(toHost.t) > 0) {
            this.endPoints = [b, a];
            [fromHost, toHost] = [toHost, fromHost];
        }
        const [endpoint, target] = this.endPoints;
        const sourcePitchNode = findPitchNode(columns, endpoint, fromHost);
        const targetPitchNode = findPitchNode(columns, target, toHost);
        if (!sourcePitchNode || !targetPitchNode) {
            diagnostics.push(new WarningDiagnostic(
                "W_GLISS_NO_PITCH",
                "@gliss 端点没有可用音高",
                this.sourceSpan,
            ));
            return;
        }
        this.direction = Math.sign(targetPitchNode.resolvedMidi - sourcePitchNode.resolvedMidi);

        const emit = endpoint.emitPlayback;
        const targetMidi = targetPitchNode.resolvedMidi + (targetPitchNode.playbackState?.pitchShift ?? 0);
        endpoint.emitPlayback = emitter => {
            emit?.call(endpoint, emitter);
            const { start: glissStart, end: glissEnd } = emitter;
            emitter.defer(context => {
                for (let i = context.notes.length - 1; i >= 0; i--) {
                    const note = context.notes[i];
                    if (note.track !== emitter.track) continue;
                    if (!note.end.equals(glissEnd)) return;
                    context.transform(note, (_ctx, owned) => {
                        const item = owned.at(-1)!;
                        const startFrom = glissStart.compare(item.start) > 0 ? glissStart : item.start;
                        const steps = Math.abs(targetMidi - item.midi);
                        if (item.end.compare(startFrom) <= 0 || steps <= 1) return;
                        const dir = Math.sign(targetMidi - item.midi);
                        const step = item.end.clone().sub(startFrom).div(steps);
                        return [
                            ...owned.slice(0, -1),
                            ...Array.from({ length: steps }, (_, k) => ({
                                ...item,
                                start: k === 0 ? item.start.clone() : step.clone().mul(k).add(startFrom),
                                end: step.clone().mul(k + 1).add(startFrom),
                                midi: item.midi + k * dir,
                            })),
                        ];
                    });
                    return;
                }
            });
        };
    }

    /** 端点所在的行与时间列；不在同一排版域的不同时间列时为 undefined */
    private locate(lines: readonly LineView[], lineOf: LineOf) {
        const [endpoint, target] = this.endPoints;
        const fromLine = lines[lineOf(endpoint)];
        const toLine = lines[lineOf(target)];
        const fromNode = fromLine && columnNode(endpoint, fromLine);
        const toNode = toLine && columnNode(target, toLine);
        const start = fromNode ? fromLine.columnOf(fromNode) : -1;
        const end = toNode ? toLine.columnOf(toNode) : -1;
        if (!fromLine || !toLine || start < 0 || end < 0 || (fromLine === toLine && end <= start)) return;
        return { fromLine, toLine, fromNode, toNode, start, end };
    }

    /** 为箭头登记水平留白 */
    prepareHorizontal(lines: readonly LineView[], { lineOf, hostOf }: LayoutContext) {
        const [endpoint, target] = this.endPoints;
        const located = this.locate(lines, lineOf);
        if (!located) throw new ErrorDiagnostic(
            "E_GLISS_DOMAIN",
            "@gliss 的端点必须位于同一排版域的不同时间列",
            this.sourceSpan,
        );
        const { fromLine, toLine, fromNode, toNode, start, end } = located;
        const from = hostOf(fromNode), to = hostOf(toNode);
        const span = Math.max(sizeOf(endpoint), sizeOf(target)) * 1.4;
        const right = from.box.w - from.box.anchor + span;
        // 只扩张求解器占位，不改变端点图形、附点位置或下一轮的 box
        if (fromLine === toLine) {
            reserveSpan(fromLine, fromNode, toNode, { width: right + to.box.anchor });
            return;
        }
        const lastCol = fromLine.columns.length - 1;
        if (start < lastCol) {
            const lastRight = Math.max(...fromLine.columns[lastCol].map(h => h.box.w - h.box.anchor));
            reserveSpan(fromLine, fromNode, fromLine.columns[lastCol][0].node, { width: right - lastRight });
        } else {
            fromLine.registerHorizontalLayoutHook([fromNode, fromNode], ({ columns }) => {
                const element = columns[start].find(item => item.time === fromNode);
                if (element) padSide(element, "R", right);
            });
        }
        const left = to.box.anchor + span;
        const entry = toLine.trackRuns.get(target.track)?.find(item => !item.node.T.isZero());
        if (entry && toLine.columnOf(entry.node) < end) {
            reserveSpan(toLine, entry.node, toNode, { width: left - entry.box.anchor });
        } else {
            toLine.registerHorizontalLayoutHook([toNode, toNode], ({ columns }) => {
                const element = columns[end].find(item => item.time === toNode);
                if (element) padSide(element, "L", left);
            });
        }
    }


    createGeometry(context: AttachmentLayoutContext) {
        const { line } = context;
        const [from, to] = this.endPoints.map(context.hostOf);
        const first = context.lineOf(from.node), last = context.lineOf(to.node);
        const size = Math.max(sizeOf(from.node), sizeOf(to.node));
        const gap = size * 0.12;
        const dy = from.node.track === to.node.track ? (this.direction ?? 0) * size * 0.24 : 0;
        const start = { x: from.box.x + from.box.w + gap, y: from.box.y + from.box.visualAxis + dy };
        const end = {
            x: to.box.x - gap,
            y: from.node.track === to.node.track && this.direction === undefined && first === last
                ? start.y
                : to.box.y + to.box.visualAxis - dy,
        };
        const pairs = [[start, end, first] as const];
        if (first !== last) {
            const end1X = Math.max(start.x + size, context.lineSpan(first, from.node.track).right);
            const start2X = Math.min(end.x - size, context.lineSpan(last, to.node.track).left);
            const w1 = end1X - start.x;
            // 两段在换行处的切点共用，按布局位置算一次：后置平移只移动各段自己的端点
            const cut = context.scratch(this, () => dy * (1 - 2 * w1 / (w1 + end.x - start2X)));
            pairs[0] = [start, { x: end1X, y: start.y - dy + cut }, first];
            pairs.push([{ x: start2X, y: end.y + dy + cut }, end, last]);
        } else if (end.x <= start.x) {
            throw new ErrorDiagnostic(
                "E_GLISS_SPACE",
                "@gliss 的端点之间没有可用的水平绘制空间",
                this.sourceSpan,
            );
        }
        const strokeWidth = size * 0.05;
        const commands: PathCommand[] = [];
        const regions = pairs.flatMap(([s, e, at], i) => {
            if (at !== line) return [];
            const part: PathCommand[] = [{ op: "M", ...s }, { op: "L", ...e }];
            if (i === pairs.length - 1) {
                const angle = Math.atan2(e.y - s.y, e.x - s.x);
                const length = Math.min(size * 0.3, Math.hypot(e.x - s.x, e.y - s.y) * 0.35);
                const wing = (offset: number) => ({
                    x: e.x - length * Math.cos(angle + offset),
                    y: e.y - length * Math.sin(angle + offset),
                });
                part.push({ op: "M", ...wing(-Math.PI / 6) }, { op: "L", ...e }, { op: "L", ...wing(Math.PI / 6) });
            }
            commands.push(...part);
            const bounds = pathBounds(part);
            return [{
                x: bounds.x - strokeWidth / 2, y: bounds.y - strokeWidth / 2,
                w: bounds.w + strokeWidth, h: bounds.h + strokeWidth,
            }];
        });
        return {
            regions,
            paint: (painter: Painter) => {
                painter.drawPath(commands, { fill: "none", stroke: "#000", strokeWidth });
            },
        };
    }
}
