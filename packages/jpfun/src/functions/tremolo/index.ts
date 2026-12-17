import { ErrorDiagnostic } from "../../diagnostic.js";
import type { Fraction } from "../../fraction.js";
import { reserveHost } from "../../layout/host.js";
import { widenSpan } from "../../layout/horizontal.js";
import { breathOf } from "../../layout/model.js";
import { pathBounds } from "../../layout/path.js";
import type { AttachmentLayoutContext, AttachmentRead, LineView, LayoutAttachment, LayoutContext, LayoutHost, LayoutPoint } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringGroup } from "../../lowering/types.js";
import type {
    PlaybackNote,
    PlaybackOrigin,
    PlaybackSpan,
    PlaybackTransform,
} from "../../playback/types.js";
import type { Painter, PathCommand } from "../../render/types.js";
import {
    ASTFunctionNode,
    type ASTFunctionClass, type FunctionDef,
    type ASTNodeBase,
    type FunctionArgs,
    type ParserContext,
    type SourceSpan,
} from "../ASTtypes.js";
import { sizeOf, type TemporalNodeBase } from "../temporal.js";

const MAX_SUBNOTES = 256;

function isDash(node: TemporalNodeBase): boolean {
    return node.ast instanceof ASTFunctionNode && node.ast.callName === "dash";
}

function isAudibleNote(item: PlaybackSpan): item is PlaybackNote {
    return "midi" in item;
}

/** 复合体沿宿主或成员展开，收集其中的发声音符 */
function collectNotes(node: TemporalNodeBase, notes: TemporalNodeBase[] = []): TemporalNodeBase[] {
    if ("host" in node && (node.host as TemporalNodeBase).visual) {
        return collectNotes(node.host as TemporalNodeBase, notes);
    }
    if ("members" in node && Array.isArray(node.members)) {
        for (const member of node.members as TemporalNodeBase[]) collectNotes(member, notes);
        return notes;
    }
    if (typeof (node as { resolvedMidi?: unknown }).resolvedMidi === "number"
        || (node.ast as { name?: unknown }).name === "9") {
        notes.push(node);
    }
    return notes;
}

function visualCenterY(node: TemporalNodeBase, { hostOf }: AttachmentLayoutContext): number {
    const axes = collectNotes(node).map(note => hostOf(note).box).map(box => box.y + box.visualAxis);
    return (Math.min(...axes) + Math.max(...axes)) / 2;
}

function collectVisitSpans(
    list: readonly PlaybackSpan[],
    target: TemporalNodeBase,
    endAt?: Fraction,
): PlaybackSpan[] {
    let targetOrigin: PlaybackOrigin | undefined;
    const matched: PlaybackSpan[] = [];
    for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i];
        if (item.origins.at(-1)!.node.track !== target.track) continue;
        const origin = item.origins.find(entry => entry.node === target);
        if (!targetOrigin) {
            if (!origin) continue;
            targetOrigin = origin;
        } else if (origin !== targetOrigin) {
            break;
        }
        if (endAt && !item.end.equals(endAt)) return [];
        matched.push(item);
    }
    return matched;
}

function singleTremoloTransform(n: number): PlaybackTransform {
    const rate = 1 << n;
    return (_context, owned) => {
        const result: PlaybackNote[] = [];
        for (const note of owned) {
            const duration = note.end.clone().sub(note.start);
            const count = Math.min(MAX_SUBNOTES, Math.max(2, Math.round(duration.toNumber() * rate)));
            const step = duration.div(count);
            for (let i = 0; i < count; i++) {
                const start = step.clone().mul(i).add(note.start);
                result.push({
                    ...note,
                    start,
                    end: start.clone().add(step),
                });
            }
        }
        return result;
    };
}

export class TremoloNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["tremolo"],
        description: "震音（同音震音与双音交替震音）",
        details: `\
~~~jpfun
@tremolo(5, n=3)
@tremolo({#5,^7, 2^4}, n=3)
~~~
- **单音震音**：内容为单个音符或和弦（后可接增时线 \`-\`），斜杠记在最末元素右下角，播放时按 \`1 / 2^n\` 四分音符时值同音重复。
- **双音震音**：内容为两个同轨、等时值的相邻音符或和弦，斜杠记在两音之间，播放时在两音总时值内按 \`1 / 2^n\` 四分音符时值交替发声。`,
        args: [
            { type: "content" as const, default: null, description: "单个音符（可带增时线）或两个等时值的音符/和弦" },
            { name: "n", type: "number" as const, default: 3, description: "斜杠数量，取 1..3 的整数" },
        ],
    };

    readonly content: ASTNodeBase;
    readonly n: number;
    override get children() { return [this.content]; }

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        const [content, n] = this.getArgValue(args, ctx) as [ASTNodeBase, number];
        if (!Number.isSafeInteger(n) || n < 1 || n > 3) {
            throw new ErrorDiagnostic(
                "E_TREMOLO_INVALID_N",
                "@tremolo 的斜杠数 n 必须是 1 到 3 的整数",
                span,
            );
        }
        this.content = content;
        this.n = n;
        content.parent = this;
    }

    override loweringEnter(ctx: LoweringContext) {
        for (let ancestor = this.parent; ancestor; ancestor = ancestor.parent) {
            if (ancestor instanceof TremoloNode) {
                throw new ErrorDiagnostic(
                    "E_TREMOLO_CONTENT",
                    "@tremolo 不能嵌套 @tremolo",
                    this.sourceSpan,
                );
            }
        }
        const group: TremoloGroup = {
            nodes: [],
            onTemporal(node) { if (node.visual) group.nodes.push(node); },
        };
        ctx.beginLoweringGroup(this, group);
        return [];
    }

    override loweringExit(ctx: LoweringContext) {
        const { nodes } = ctx.endLoweringGroup<TremoloGroup>(this);
        const isSingle = nodes.length >= 1 && !isDash(nodes[0]) && nodes.slice(1).every(isDash);
        const isPair = nodes.length === 2 && !isDash(nodes[0]) && !isDash(nodes[1]);
        if ((!isSingle && !isPair) || nodes.some(node => node.T.compare(0) <= 0)) {
            throw new ErrorDiagnostic(
                "E_TREMOLO_CONTENT",
                "@tremolo 的内容必须是单个音符（可带增时线）或两个等时值的音符/和弦",
                this.sourceSpan,
            );
        }
        if (nodes.some(node => node.track !== nodes[0].track)) {
            throw new ErrorDiagnostic(
                "E_TREMOLO_CROSS_TRACK",
                "@tremolo 的内容必须位于同一音轨",
                this.sourceSpan,
            );
        }

        const attachment = new TremoloAttachment(nodes, this);
        ctx.addAttachment(attachment);
        ctx.deferFinalize(() => attachment.finalize());
        return [];
    }

    override toString(source: string) {
        return `@tremolo(${this.content.toString(source)}, n=${this.n})`;
    }
}

TremoloNode satisfies ASTFunctionClass;

interface TremoloGroup extends LoweringGroup {
    nodes: TemporalNodeBase[];
}

class TremoloAttachment implements LayoutAttachment {
    readonly kind = "tremolo";
    readonly layer = "foreground" as const;
    readonly endPoints: readonly TemporalNodeBase[];
    get sourceSpan() { return this.owner.sourceSpan; }

    constructor(
        private readonly nodes: readonly TemporalNodeBase[],
        private readonly owner: TremoloNode,
    ) {
        const isSingle = nodes.length === 1 || isDash(nodes[1]);
        this.endPoints = isSingle ? [nodes.at(-1)!] : [nodes[0], nodes[1]];
    }

    finalize() {
        const { nodes, owner, endPoints } = this;
        const single = endPoints.length === 1;
        if (collectNotes(nodes[0]).length === 0 || (!single && collectNotes(nodes[1]).length === 0)) {
            throw new ErrorDiagnostic(
                "E_TREMOLO_CONTENT",
                "@tremolo 的目标必须包含发声音符",
                owner.sourceSpan,
            );
        }
        if (single) {
            const target = nodes[0];
            const transform = singleTremoloTransform(owner.n);
            const emit = target.emitPlayback;
            target.emitPlayback = emitter => {
                emit?.call(target, emitter);
                emitter.defer(context => {
                    for (const span of collectVisitSpans(context.spans, target)) {
                        if (isAudibleNote(span)) context.transform(span, transform);
                    }
                });
            };
            return;
        }

        const [first, second] = nodes;
        if (!first.T.equals(second.T)) throw new ErrorDiagnostic(
            "E_TREMOLO_DURATION_MISMATCH",
            "@tremolo 双音震音的两个目标时值必须相等",
            owner.sourceSpan,
        );
        const emitSecond = second.emitPlayback;
        second.emitPlayback = emitter => {
            emitSecond?.call(second, emitter);
            const { start: secondStart, end: t2 } = emitter;
            emitter.defer(context => {
                const firstSpans = collectVisitSpans(context.spans, first, secondStart);
                const secondSpans = collectVisitSpans(context.spans, second);
                if (firstSpans.length === 0 || secondSpans.length === 0) return;

                const t0 = firstSpans.reduce((min, s) => s.start.compare(min) < 0 ? s.start : min, firstSpans[0].start).clone();
                const total = t2.clone().sub(t0);
                const pairs = Math.min(
                    MAX_SUBNOTES / 2,
                    Math.max(2, Math.round(total.toNumber() * (1 << (owner.n - 1)))),
                );
                const step = total.clone().div(pairs * 2);

                const slice = (divisor: number, extendTail: boolean): PlaybackTransform => (_ctx, owned) => owned.flatMap(item => {
                    const baseEnd = item.end.compare(t2) > 0 ? t2 : item.end;
                    const sliceStep = baseEnd.clone().sub(item.start).div(divisor);
                    const out: PlaybackNote[] = [];
                    for (let k = 0; k < pairs; k++) {
                        const start = sliceStep.clone().mul(2 * k).add(item.start);
                        const end = extendTail && k === pairs - 1 && item.end.compare(t2) > 0
                            ? item.end.clone()
                            : start.clone().add(sliceStep);
                        out.push({ ...item, start, end });
                    }
                    return out;
                });

                const evenTransform = slice(pairs * 2, false);
                const oddTransform = slice(pairs * 2 - 1, true);
                for (const span of firstSpans) {
                    span.start.copyFrom(t0);
                    span.end.copyFrom(t2);
                    if (isAudibleNote(span)) context.transform(span, evenTransform);
                }
                for (const span of secondSpans) {
                    span.start.copyFrom(t0).add(step);
                    span.end.copyFrom(t2);
                    if (isAudibleNote(span)) context.transform(span, oddTransform);
                }
            });
        };
    }

    /** 单音震音在宿主右侧留出斜线的位置；斜线越出宿主上下的部分报为墨迹，只让包住宿主的框容下它 */
    reserve(host: LayoutHost) {
        if (this.endPoints.length !== 1) return;
        reserveHost(host, { right: host.box.w - host.box.anchor + sizeOf(host.node) * 0.6 });
        return this.single(host, { x: 0, y: 0 }).region;
    }

    /**
     * 震音不跨谱面行，双音震音的两个端点在同一行相邻。斜线占据两音之间：两音的锚点至少隔开两个音与斜线，自然距离再加上两音的弹性余量；
     * 这是两音之间的距离，落在中间的其他声部不必让开它
     */
    prepareHorizontal(lines: readonly LineView[], { lineOf, hostOf }: LayoutContext) {
        const [from, to] = this.endPoints;
        const line = lines[lineOf(from)];
        if (!line || line.columnOf(from) < 0) return;
        if (this.nodes.some(member => lineOf(member) !== line.index))
            throw new ErrorDiagnostic("E_TREMOLO_CROSS_LINE", "@tremolo 不支持跨谱面行", this.sourceSpan);
        if (!to || line.columnOf(to) < 0) return;
        const start = line.columnOf(from);
        if (line.columnOf(to) <= start || line.trackIndexOf(to) !== line.trackIndexOf(from) + 1) {
            throw new ErrorDiagnostic(
                "E_TREMOLO_ADJACENT",
                "@tremolo 双音震音的两个端点必须在同一谱面行相邻",
                this.owner.sourceSpan,
            );
        }
        const { box } = hostOf(from);
        const need = box.w - box.anchor + Math.max(sizeOf(from), sizeOf(to)) * 0.84 + hostOf(to).box.anchor;
        line.registerHorizontalLayoutHook([from, to], context => {
            const { columns, start, end } = context;
            const head = columns[start].find(item => item.time === from), tail = columns[end].find(item => item.time === to);
            if (head && tail) widenSpan(context, start, end, need, need + breathOf(head, "R") + breathOf(tail, "L"));
        });
    }

    /** 端点，双音震音还有决定斜线高度的各个发声音符 */
    reads(): readonly AttachmentRead[] {
        const [from, to] = this.endPoints;
        return to ? [from, to, ...collectNotes(from), ...collectNotes(to)] : this.endPoints;
    }
    createGeometry(context: AttachmentLayoutContext) {
        const [host, to] = this.endPoints.map(context.hostOf);
        const { commands, strokeWidth, region } = to ? this.double(host, to, context) : this.single(host, host.box);
        return {
            regions: [region],
            paint(painter: Painter) {
                painter.drawPath(commands, { fill: "none", stroke: "#000", strokeWidth });
            },
        };
    }

    /** 单音震音的斜线，origin 是宿主墨迹盒的左上角：预留时取原点，得到相对墨迹盒的墨迹 */
    private single(host: LayoutHost, origin: Readonly<LayoutPoint>) {
        const size = sizeOf(host.node);
        const left = origin.x + host.box.w + size * 0.1;
        return this.strokes(size, left, left + size * 0.34, origin.y + host.box.visualAxis + size * 0.14, size * 0.18, size * 0.12);
    }

    private double(host: LayoutHost, to: LayoutHost, context: AttachmentLayoutContext) {
        const size = Math.max(sizeOf(host.node), sizeOf(to.node));
        const gap = size * 0.12;
        const availLeft = host.box.x + host.box.w + gap;
        const availRight = to.box.x - gap;
        if (availRight <= availLeft) {
            throw new ErrorDiagnostic(
                "E_TREMOLO_SPACE",
                "@tremolo 的端点之间没有可用的水平绘制空间",
                this.owner.sourceSpan,
            );
        }
        const spanX = Math.min(availRight - availLeft, size * 1.2);
        const midX = (availLeft + availRight) / 2;
        const centerY = (visualCenterY(host.node, context) + visualCenterY(to.node, context)) / 2;
        const rise = Math.min(size * 0.26, Math.max(size * 0.16, spanX * 0.32));
        return this.strokes(size, midX - spanX / 2, midX + spanX / 2, centerY, rise, size * 0.13);
    }

    private strokes(size: number, left: number, right: number, centerY: number, rise: number, stepY: number) {
        const { n } = this.owner;
        const strokeWidth = Math.max(1, size * 0.06);
        const commands: PathCommand[] = [];
        for (let i = 0; i < n; i++) {
            const midY = centerY + (i - (n - 1) / 2) * stepY;
            commands.push(
                { op: "M", x: left, y: midY + rise / 2 },
                { op: "L", x: right, y: midY - rise / 2 },
            );
        }
        const bounds = pathBounds(commands);
        const region = {
            x: bounds.x - strokeWidth / 2,
            y: bounds.y - strokeWidth / 2,
            w: bounds.w + strokeWidth,
            h: bounds.h + strokeWidth,
        };
        return { commands, strokeWidth, region };
    }
}
