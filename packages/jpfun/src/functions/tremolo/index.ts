import { ErrorDiagnostic } from "../../diagnostic.js";
import type { Fraction } from "../../fraction.js";
import { reserveHost } from "../../layout/host.js";
import { widenSpan } from "../../layout/horizontal.js";
import { pathBounds } from "../../layout/path.js";
import type { AttachmentLayoutContext, AttachmentRead, LineView, LayoutAttachment, LayoutContext, LayoutHost, LayoutPoint } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringGroup } from "../../lowering/types.js";
import { noteTarget } from "../../playback/event.js";
import type { PlaybackEmitter, PlaybackNote, PlaybackTransform } from "../../playback/types.js";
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

type PlayedGroup = Pick<PlaybackEmitter, "spans" | "notes">;

function visualCenterY(notes: readonly TemporalNodeBase[], { hostOf }: AttachmentLayoutContext): number {
    const axes = notes.map(note => hostOf(note).box).map(box => box.y + box.visualAxis);
    return (Math.min(...axes) + Math.max(...axes)) / 2;
}

/** 记谱用起音成员定位，播放只收集本次访问新增的主体区间 */
function tremoloTarget(node: TemporalNodeBase) {
    const { members, full, owns } = noteTarget(node);
    if (full?.noteRole === "sustain") return;
    const attacks = members.filter(({ noteRole, ast }) => {
        if (!noteRole) throw new ErrorDiagnostic(
            "E_TREMOLO_CONTENT", "@tremolo 的占时成员须声明 noteRole 或提供 mainMembers()", ast.sourceSpan,
        );
        return noteRole === "attack";
    });
    const emit = node.emitPlayback;
    function play(emitter: PlaybackEmitter): PlayedGroup {
        const spanStart = emitter.spans.length, noteStart = emitter.notes.length;
        emit?.call(node, emitter);
        const notes = emitter.notes.slice(noteStart).filter(owns);
        // 双音震音同步调整无声区间的边界。全部新增区间都有声时复用筛选结果
        const spans = emitter.spans.length - spanStart === emitter.notes.length - noteStart
            ? notes : emitter.spans.slice(spanStart).filter(owns);
        return { spans, notes };
    }
    return { node, play, attacks };
}

/** 双音每轮两格，轮数取整保证两组交替完整 */
function slotCount(duration: Fraction, rate: number, stride = 1) {
    const rounds = Math.round(duration.toNumber() * rate / stride);
    return Math.min(MAX_SUBNOTES / stride, Math.max(2, rounds)) * stride;
}

/** 单音每格起奏，双音每隔一格起奏。占据末格的音承接增时线 */
function strokes(note: PlaybackNote, duration: Fraction, slots: number, stride = 1) {
    const step = duration.div(slots);
    const result: PlaybackNote[] = [];
    for (let i = 0; i < slots; i += stride) {
        const start = step.clone().mul(i).add(note.start);
        result.push({ ...note, start, end: i + 1 === slots ? note.end.clone() : start.clone().add(step) });
    }
    return result;
}

/** 两组共用终点，第二组晚一格起奏 */
function alternate(emitter: PlaybackEmitter, first: PlayedGroup, second: PlayedGroup, rate: number) {
    const start = first.spans.reduce((min, span) => span.start.compare(min) < 0 ? span.start : min, first.spans[0].start);
    const end = emitter.end;
    const duration = end.clone().sub(start);
    const count = slotCount(duration, rate, 2);
    const secondStart = start.clone().add(duration.div(count));
    for (const [i, group] of [first, second].entries()) {
        const transform: PlaybackTransform = (_, notes) => notes.flatMap(note => {
            // 前序装饰可能已经把后续延音拆成独立子音，只细分双音窗口内的部分
            if (note.start.compare(end) >= 0) return note;
            const until = note.end.compare(end) > 0 ? end : note.end;
            return strokes(note, until.clone().sub(note.start), count - i, 2);
        });
        for (const span of group.spans) {
            span.start.copyFrom(i === 0 ? start : secondStart);
            span.end.copyFrom(end);
        }
        for (const note of group.notes) emitter.transform(note, transform);
    }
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
        ctx.beginLoweringGroup(this, new TremoloAttachment(this));
        return [];
    }

    override loweringExit(ctx: LoweringContext) {
        const attachment = ctx.endLoweringGroup<TremoloAttachment>(this);
        const { nodes } = attachment;
        if (!nodes.length || nodes.some(node => node.T.compare(0) <= 0)) {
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

        ctx.addAttachment(attachment);
        // 借时和整休固化后确定端点，供小节号等后续附件读取
        ctx.deferFinalize(() => attachment.finalize(), -1);
        return [];
    }

    override toString(source: string) {
        return `@tremolo(${this.content.toString(source)}, n=${this.n})`;
    }
}

TremoloNode satisfies ASTFunctionClass;

class TremoloAttachment implements LoweringGroup, LayoutAttachment {
    readonly kind = "tremolo";
    readonly layer = "foreground" as const;
    readonly nodes: TemporalNodeBase[] = [];
    endPoints: readonly TemporalNodeBase[] = [];
    private attacks: TemporalNodeBase[][] = [];
    get sourceSpan() { return this.owner.sourceSpan; }

    constructor(private readonly owner: TremoloNode) {}

    onTemporal(node: TemporalNodeBase) {
        if (node.visual) this.nodes.push(node);
    }

    finalize() {
        const { nodes, owner } = this;
        const [first, ...tail] = nodes.map(tremoloTarget);
        const second = tail.find(Boolean);
        if (second && nodes.length !== 2) {
            throw new ErrorDiagnostic("E_TREMOLO_CONTENT", "@tremolo 的单音目标后只能接独占完整时值的增时线", owner.sourceSpan);
        }
        if (!first?.attacks.length || second && !second.attacks.length) {
            throw new ErrorDiagnostic(
                "E_TREMOLO_CONTENT",
                "@tremolo 的目标必须包含发声音符",
                owner.sourceSpan,
            );
        }
        const rate = 1 << owner.n;
        if (!second) {
            this.endPoints = [nodes.at(-1)!];
            const transform: PlaybackTransform = (_, notes) => notes.flatMap(note => {
                const duration = note.end.clone().sub(note.start);
                return strokes(note, duration, slotCount(duration, rate));
            });
            first.node.emitPlayback = emitter => {
                for (const note of first.play(emitter).notes) emitter.transform(note, transform);
            };
            return;
        }

        if (!first.node.T.equals(second.node.T)) throw new ErrorDiagnostic(
            "E_TREMOLO_DURATION_MISMATCH",
            "@tremolo 双音震音的两个目标时值必须相等",
            owner.sourceSpan,
        );
        this.endPoints = nodes;
        this.attacks = [first.attacks, second.attacks];
        // 每轮播放编译各有一份 spans，跳转后单独访问第二组时不能重复消费第一组
        const pending = new WeakMap<PlaybackEmitter["spans"], PlayedGroup>();
        first.node.emitPlayback = emitter => { pending.set(emitter.spans, first.play(emitter)); };
        second.node.emitPlayback = emitter => {
            const { spans, start } = emitter;
            const firstGroup = pending.get(spans);
            pending.delete(spans);
            // 第二组自身的增时线可能延长第一组，先按进入时的边界确认相邻关系
            const adjacent = firstGroup?.spans.length && firstGroup.spans.every(span => span.end.equals(start));
            const secondGroup = second.play(emitter);
            if (adjacent && secondGroup.spans.length) alternate(emitter, firstGroup, secondGroup, rate);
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
            const { start, end, edge } = context;
            widenSpan(context, start, end, need, need + edge(start, "R", from, "breath") + edge(end, "L", to, "breath"));
        });
    }

    /** 端点，双音震音还有决定斜线高度的各个发声音符 */
    reads(): readonly AttachmentRead[] {
        const [from, to] = this.endPoints;
        return to ? [from, to, ...this.attacks[0], ...this.attacks[1]] : this.endPoints;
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
        const centerY = (visualCenterY(this.attacks[0], context) + visualCenterY(this.attacks[1], context)) / 2;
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
