import { ErrorDiagnostic } from "../../diagnostic.js";
import { Fraction } from "../../fraction.js";
import type { HorizontalLayoutHook, LineView, LayoutHost, LayoutPrepareContext } from "../../layout/types.js";
import { TimeColumn, type LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringResult } from "../../lowering/types.js";
import type { Track } from "../../lowering/track.js";
import type { PlaybackEmitter } from "../../playback/types.js";
import type { GlyphMetrics, Painter, TextStyle } from "../../render/types.js";
import {
    ASTFunctionNode, ASTNodeBase, type ASTFunctionClass, type FunctionDef, type FunctionArgs,
    type LengthValue, type ParserContext, type SourceSpan,
} from "../ASTtypes.js";
import { MERGE_KEY_ANCHOR, MERGE_KEY_INSERTION, noteMembers, sizeOf, TemporalNodeBase, type NoteSource, type TimeState } from "../temporal.js";

export class RestNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["rest"],
        description: "多小节休止",
        details: `\
~~~jpfun
@meter(4,4) | @rest(19) |
~~~
使用当前拍号产生 19 个整小节的静音（必须先声明拍号）`,
        args: [
            {
                name: "n",
                description: "休止的小节数",
                type: "number" as const,
                default: 1
            },
            {
                name: "width",
                description: "横线的最小宽度",
                type: "length" as const,
                default: { px: 0, em: 3 }
            },
            {
                name: "size",
                description: "数字字号与笔画尺寸",
                type: "length" as const,
                default: { px: 0, em: 1 }
            },
        ],
    };

    readonly count: number;
    readonly width: number;
    readonly size: number;
    readonly font: string;
    readonly weight: number;

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        const [count, width, size] = this.getArgValue(args, ctx) as [number, LengthValue, LengthValue];
        if (!Number.isSafeInteger(count) || count <= 0 || count > 0xffffffff) {
            throw new ErrorDiagnostic("E_REST_COUNT", "@rest 的 n 必须是正整数，且不能超出支持范围", span);
        }
        this.count = count;
        this.width = ctx.length2px(width);
        this.size = ctx.length2px(size);
        if (!Number.isFinite(this.width) || this.width < 0 || !Number.isFinite(this.size) || this.size <= 0) {
            throw new ErrorDiagnostic("E_REST_SIZE", "@rest 的 width 必须有限且非负，size 必须有限且为正", span);
        }
        this.font = ctx.variables.numberfont;
        this.weight = ctx.variables.numberweight;
    }

    // 可以被 volta 这样的标记
    override labelable() { return this; }

    override loweringEnter(ctx: LoweringContext) {
        // 先于拍号校验（默认 order=0）补入多小节休止内部的虚拟小节边界
        ctx.deferFinalize(RestNode.loweringFinalize, -10);
        return [new RestTemporal(this)];
    }

    private static loweringFinalize(result: LoweringResult) {
        // 只有全局休止列需要校验后继和补入小节边界
        const rests = new Map<TemporalNodeBase, RestTemporal>();
        // 首次补入虚拟边界时，跳过所有已分配的事件序号，包括折叠成员
        let order = 0;
        for (const events of result.astToTemporal.values()) for (const event of events) {
            order = Math.max(order, event.order + 1);
            if (!(event instanceof RestTemporal) || event.measureDuration.isZero()) continue;
            // 只登记休止列中与宿主同轨的首个休止，跳过私有倚音
            const host = event.rootHost;
            if (host.mergeKey !== MERGE_KEY_INSERTION || host.track !== event.track) continue;
            const first = rests.get(host);
            if (!first || event.order < first.order) rests.set(host, event);
        }
        if (!rests.size) return;
        // 成员的排列顺序和 AST 索引顺序都可能与创建顺序不同
        function firstOnTrack(host: TemporalNodeBase) {
            let first: (TemporalNodeBase & NoteSource) | undefined;
            for (const member of noteMembers(host)) {
                // 整休本身也发布无声区间，只有音符或增时线决定是否承接前一整休
                if (!member.noteRole || member instanceof RestTemporal) continue;
                if (member.track === host.track && (!first || member.order < first.order)) first = member;
            }
            return first;
        }

        const columns: TimeColumn[] = [];
        const afterRest = new Set<Track>();
        // 保留原时间列，并在休止列后追加其内部小节边界
        for (const column of result.columns) {
            columns.push(column);
            if (!afterRest.size && column.mergeKey !== MERGE_KEY_INSERTION) continue;
            let longest: RestTemporal | undefined;
            // 检查各轨是否用增时线延续休止，同时选出同列最长休止
            for (let i = 0; i < column.length; i++) {
                const node = column[i];
                if (node.T.compare(0) <= 0) continue;
                const first = afterRest.delete(node.track) ? firstOnTrack(node) : undefined;
                if (first?.noteRole === "sustain") {
                    throw new ErrorDiagnostic("E_REST_SUSTAIN", "增时线不能延续整小节休止", first.ast.sourceSpan);
                }
                const rest = rests.get(node);
                if (!rest) continue;
                afterRest.add(node.track);
                if (!longest || rest.T.compare(longest.T) > 0) longest = rest;
            }
            if (!longest || longest.ast.count === 1) continue;
            const time = column.t.clone();
            // 按小节时长补入 n−1 个不可见边界；时间已固化，不再参与声部归并
            for (let index = 1; index < longest.ast.count; index++) {
                time.add(longest.measureDuration);
                const boundary = new TemporalNodeBase();
                boundary.ast = new ASTNodeBase(longest.ast.sourceSpan, longest.ast);
                boundary.t.copyFrom(time);
                boundary.track = longest.track;
                boundary.order = order++;
                boundary.mergeKey = MERGE_KEY_ANCHOR;
                result.astToTemporal.set(boundary.ast, [boundary]);
                columns.push(new TimeColumn(boundary));
            }
        }
        result.columns = columns;
    }

    override toString() { return `@rest(${this.count})`; }
}

RestNode satisfies ASTFunctionClass;

interface RestLayout {
    textStyle: TextStyle;
    metrics: GlyphMetrics;
    lineWidth: number;
}

class RestTemporal extends TemporalNodeBase implements NoteSource {
    override mergeKey = MERGE_KEY_INSERTION;
    readonly measureDuration = new Fraction();

    get noteRole() { return "silent" as const; }

    constructor(override ast: RestNode) { super(); }

    override onTimeState(state: TimeState) {
        const measure = state.meter;
        if (!(measure instanceof Fraction)) {
            throw new ErrorDiagnostic("E_REST_METER", "整小节休止前必须有实际生效的显式拍号", this.ast.sourceSpan);
        }
        if (!Number.isSafeInteger(measure.numerator * this.ast.count)) {
            throw new ErrorDiagnostic("E_REST_COUNT", "@rest 的总时值超出支持范围", this.ast.sourceSpan);
        }
        this.measureDuration.copyFrom(measure);
        this.T.copyFrom(measure).mul(this.ast.count);
        return this.T;
    }

    override emitPlayback(emitter: PlaybackEmitter) {
        emitter.span({ start: emitter.start, end: emitter.end });
    }

    override prepareLayout(host: LayoutHost<RestLayout>, context: LayoutPrepareContext) {
        const size = sizeOf(this);
        const { box } = host;
        // 抵消布局器的时长平方根缩放，左右弹簧自然长度固定为 6px
        const alpha = 6 / Math.sqrt(this.T.toNumber());
        host.springConfig.alpha_L = host.springConfig.alpha_R = alpha;
        const textStyle = Object.freeze({ fontSize: size, fontFamily: this.ast.font, fontWeight: this.ast.weight, textAlign: "center" });
        const metrics = context.textMeasurer.measureText(String(this.ast.count), textStyle);
        const lineWidth = Math.max(this.ast.width, metrics.w + size * 0.5);
        host.data = { textStyle, metrics, lineWidth };
        box.w = lineWidth + size * 0.25;
        box.h = metrics.h + size * 0.5;
        box.anchor = size * 0.4;
        box.visualAxis = box.h - size * 0.65 / 2;
    }

    override prepareHorizontal(_host: LayoutHost, line: LineView) {
        let node: TemporalNodeBase = this;
        // 向外寻找实际占据布局列的宿主，让被包装的休止也能注册横向约束
        while (line.columnOf(node) < 0 && node.foldedInto) node = node.foldedInto;
        const column = line.columnOf(node);
        if (column < 0) return;
        const barAt = (index: number) => line.columns[index]?.find(
            host => host.node.track === node.track && host.node.mergeKey === MERGE_KEY_ANCHOR)?.node ?? node;
        // 休止与相邻的小节线紧排，两侧各是一条缝：各声部都不留弹性间隙，撑满行宽时也不拉开；之后的占用（如休止上的房子）照样撑开。
        // 右侧留隙已在休止盒内，左侧与小节线之间补同样的列间隔，由只含休止一列的 hook 写入，跨过它的都看得见
        const snug: HorizontalLayoutHook = ({ start, snug }) => snug(start);
        const before = barAt(column - 1);
        if (before !== node) {
            const gap = sizeOf(this) * 0.25;
            line.registerHorizontalLayoutHook([node, node], ({ start, separate }) => separate(start, gap));
            line.registerHorizontalLayoutHook([before, node], snug);
        }
        const after = barAt(column + 1);
        if (after !== node) line.registerHorizontalLayoutHook([node, after], snug);
    }

    override paint({ box, data: { textStyle, metrics, lineWidth } }: LayoutHost<RestLayout>, painter: Painter) {
        const size = textStyle.fontSize;
        const left = box.x;
        const axis = box.y + box.visualAxis;
        const stroke = size * 0.12;
        const barStroke = stroke * 2;
        const capHeight = size * 0.65;
        const style = { fill: "#000" };
        painter.drawRect(left, axis - barStroke / 2, lineWidth, barStroke, style);
        painter.drawRect(left, axis - capHeight / 2, stroke, capHeight, style);
        painter.drawRect(left + lineWidth - stroke, axis - capHeight / 2, stroke, capHeight, style);
        painter.drawText(String(this.ast.count), left + lineWidth / 2, box.y + metrics.baseline, textStyle);
    }
}
