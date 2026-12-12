import { ErrorDiagnostic } from "../../diagnostic.js";
import { Fraction } from "../../fraction.js";
import type { HorizontalLineView, LayoutHost, LayoutPrepareContext } from "../../layout/types.js";
import { TimeColumn, type LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringResult } from "../../lowering/types.js";
import type { Track } from "../../lowering/track.js";
import type { PlaybackEmitter } from "../../playback/types.js";
import type { GlyphMetrics, Painter, TextStyle } from "../../render/types.js";
import {
    ASTFunctionNode, ASTNodeBase, type ASTFunctionClass, type FunctionDef, type FunctionArgs,
    type LengthValue, type ParserContext, type SourceSpan,
} from "../ASTtypes.js";
import { MERGE_KEY_ANCHOR, TemporalNodeBase, type TimeState } from "../temporal.js";

// 同刻状态先固化，休止只与休止合列，普通音符随后进入
const REST_KEY = Number.MAX_VALUE;
const REST_HOST = Symbol("rest.host");
type RestHost = { [REST_HOST]?: RestTemporal };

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
        // 没有全局休止列时，跳过索引扫描和边界补入
        if (!result.columns.some(column => column.mergeKey === REST_KEY)) return;
        let order = 0;
        const onsets = new Map<TemporalNodeBase, TemporalNodeBase>();
        // 扫描完整来源索引，纳入未直接出现在时间列中的折叠成员
        for (const nodes of result.astToTemporal.values()) {
            // 为新增边界预留唯一 order，并记录各宿主的最早音符
            for (const node of nodes) {
                order = Math.max(order, node.order + 1);
                if (!(node.ast instanceof ASTFunctionNode)
                    || (node.ast.callName !== "note" && node.ast.callName !== "dash")) continue;
                // 沿折叠链找到最外层宿主，将内部成员归到同一主体
                const host = node.rootHost;
                // 私有倚音属于独立轨道，不代表外层宿主的休止或起音
                if (node.track !== host.track) continue;
                const onset = onsets.get(host);
                if (!onset || node.order < onset.order) onsets.set(host, node);
            }
        }
        const columns: TimeColumn[] = [];
        const previous = new Map<Track, TemporalNodeBase>();
        // 保留原时间列，并在休止列后追加其内部小节边界
        for (const column of result.columns) {
            columns.push(column);
            let longest: RestTemporal | undefined;
            // 检查各轨是否用增时线延续休止，同时选出同列最长休止
            for (const node of column) {
                if (node.T.compare(0) > 0) {
                    const onset = onsets.get(node);
                    const before = previous.get(node.track);
                    if (before && (before as RestHost)[REST_HOST]
                        && onset?.ast instanceof ASTFunctionNode && onset.ast.callName === "dash") {
                        throw new ErrorDiagnostic("E_REST_SUSTAIN", "增时线不能延续整小节休止", onset.ast.sourceSpan);
                    }
                    previous.set(node.track, node);
                }
                const rest = (node as RestHost)[REST_HOST];
                if (rest && (!longest || rest.T.compare(longest.T) > 0)) longest = rest;
            }
            if (!longest) continue;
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
                columns.push(new TimeColumn(boundary, column.bpm));
            }
        }
        result.columns = columns;
    }

    override toString() { return `@rest(${this.count})`; }
}

RestNode satisfies ASTFunctionClass;

interface RestLayout {
    metrics: GlyphMetrics;
    lineWidth: number;
}

class RestTemporal extends TemporalNodeBase {
    declare ast: RestNode;
    readonly measureDuration = new Fraction();
    private readonly textStyle: TextStyle;

    constructor(ast: RestNode) {
        super();
        this.ast = ast;
        this.mergeKey = REST_KEY;
        (this as RestHost)[REST_HOST] = this;
        this.textStyle = { fontSize: ast.size, fontFamily: ast.font, fontWeight: ast.weight, textAlign: "center" };
    }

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
        const host: TemporalNodeBase & RestHost = this.rootHost;
        // 只登记全局休止宿主的同轨成员，私有倚音不接管宿主。
        if (host.mergeKey === REST_KEY && this.track === host.track && (!host[REST_HOST] || this.order < host[REST_HOST].order)) {
            host[REST_HOST] = this;
        }
        return this.T;
    }

    override emitPlayback(emitter: PlaybackEmitter) {
        emitter.span({ start: emitter.start, end: emitter.end });
    }

    override prepareLayout(host: LayoutHost<RestLayout>, context: LayoutPrepareContext) {
        const size = this.ast.size;
        const { box } = host;
        // 抵消布局器的时长平方根缩放，左右弹簧自然长度固定为 6px
        const alpha = 6 / Math.sqrt(this.T.toNumber());
        host.springConfig = { alpha_L: alpha, alpha_R: alpha };
        const metrics = context.textMeasurer.measureText(String(this.ast.count), this.textStyle);
        const lineWidth = Math.max(this.ast.width, metrics.w + size * 0.5);
        host.data = { metrics, lineWidth };
        box.w = lineWidth + size * 0.25;
        box.h = metrics.h + size * 0.5;
        box.anchor = size * 0.4;
        box.visualAxis = box.h - size * 0.65 / 2;
    }

    override prepareHorizontal(_host: LayoutHost, line: HorizontalLineView) {
        let node: TemporalNodeBase = this;
        // 向外寻找实际占据布局列的宿主，让被包装的休止也能注册横向约束
        while (line.columnOf(node) < 0 && node.foldedInto) node = node.foldedInto;
        const column = line.columnOf(node);
        if (column < 0) return;
        const barAt = (index: number) => line.columns[index]?.find(
            host => host.track === node.track && host.node.mergeKey === MERGE_KEY_ANCHOR)?.node ?? node;
        const first = barAt(column - 1);
        const last = barAt(column + 1);
        if (first === last) return;
        line.registerHorizontalLayoutHook(first, last, ({ columns, rows, start, end, X, fixed }) => {
            // 锁定休止及相邻小节线之间的列间距，撑满行宽时也不拉开
            for (let i = start; i < end; i++) {
                if (fixed[i]) continue;
                let distance = 0;
                // 取所有声部所需间距的最大值，避免压紧休止时造成其他声部交叠
                for (let row = 0; row < rows; row++) {
                    const left = columns[i][row];
                    const right = columns[i + 1][row];
                    // 右侧留隙已在休止盒内，只给左侧补同样的墨迹间距
                    // 缺损轨的占位元素没有主体
                    const rest = ((right.time as Partial<LayoutHost>).node as RestHost | undefined)?.[REST_HOST];
                    const gap = rest ? rest.ast.size * 0.25 : 0;
                    distance = Math.max(distance, left.WR + right.WL + gap);
                }
                const shift = X[i] + distance - X[i + 1];
                // 平移右侧已锁定的块及其末列，保留连续休止先前确定的间隙
                for (let j = i + 1; j < X.length; j++) {
                    X[j] += shift;
                    if (!fixed[j]) break;
                }
                fixed[i] = 1;
            }
        });
    }

    override paint({ box, data: { metrics, lineWidth } }: LayoutHost<RestLayout>, painter: Painter) {
        const { size, count } = this.ast;
        const left = box.x;
        const axis = box.y + box.visualAxis;
        const stroke = size * 0.12;
        const barStroke = stroke * 2;
        const capHeight = size * 0.65;
        const style = { fill: "#000" };
        painter.drawRect(left, axis - barStroke / 2, lineWidth, barStroke, style);
        painter.drawRect(left, axis - capHeight / 2, stroke, capHeight, style);
        painter.drawRect(left + lineWidth - stroke, axis - capHeight / 2, stroke, capHeight, style);
        painter.drawText(String(count), left + lineWidth / 2, box.y + metrics.baseline, this.textStyle);
    }
}
