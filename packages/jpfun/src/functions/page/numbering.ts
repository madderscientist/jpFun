import type { LoweringResult } from "../../lowering/types.js";
import { MERGE_KEY_ANCHOR, sizeOf, type TemporalNodeBase } from "../temporal.js";
import {
    isLayoutAttachment,
    type AttachmentGeometry,
    type AttachmentLayoutContext,
    type AttachmentRead,
    type LayoutAttachment,
    type LayoutContext,
    type LayoutHost,
    type LineView,
} from "../../layout/types.js";
import type { Painter, TextStyle } from "../../render/types.js";
import { Fraction } from "../../fraction.js";

/** 行首列主体所在声部的首个有时值的主体：小节号的字号与高度参照它，行首零时值的文字、记号等不使小节号变小或错位 */
const referenceOf = (view: LineView, host: LayoutHost) => view.trackRuns.get(host.node.track)?.find(item => !item.node.T.isZero()) ?? host;

/**
 * 每行行首的小节号附件
 *
 * 有连谱号的行居中对齐它的细竖线（首声部名发布的 system.left 端口），否则右对齐到版心左边界外侧，
 * 保证各行纵向对齐且不压住行首升降号或记号。纵向落在最上方声部的谱表上沿（没有谱表时按单行字身估计）之上，
 * 以及只挂在行首列上的附件（连谱号）之上；没有这种附件时还要高过该声部的首个内容
 */
class BarNumberAttachment implements LayoutAttachment {
    readonly kind = "bar-number";
    readonly layer = "foreground" as const;
    readonly sourceSpan = undefined;

    constructor(
        private readonly measureFirst: ReadonlyMap<TemporalNodeBase, number>,
        /** 端点同时的附件，从中找出端点都在行首列的 */
        private readonly anchored: readonly LayoutAttachment[],
    ) {}

    /** 端点都在某行行首列的附件（连谱号），按行；行划分之后不再变 */
    private startsOf(lines: readonly LineView[], context: LayoutContext) {
        return context.scratch(this, () => {
            const starts = new Map<number, LayoutAttachment[]>();
            for (const attachment of this.anchored) {
                const line = context.lineOf(attachment.endPoints![0]);
                const view = lines[line];
                if (!view?.columns[0]?.length || !attachment.endPoints!.every(node => view.columnOf(node) === 0)) continue;
                const list = starts.get(line);
                if (list) list.push(attachment);
                else starts.set(line, [attachment]);
            }
            return starts;
        });
    }

    /** 各行的小节号：首个有内容的行不标号，其后各行只在行首恰为小节首列时标号 */
    private numbersOf({ lines, pageOfLine, scratch }: AttachmentLayoutContext) {
        return scratch(this.measureFirst, () => {
            const numbers = new Map<number, number>();
            let started = false;
            for (const { index, columns } of lines) {
                const first = columns.find(column => column.some(host => !host.node.T.isZero()));
                if (!first) continue;
                const number = this.measureFirst.get(first[0].node);
                if (started && number !== undefined && pageOfLine(index).barNumbering) numbers.set(index, number);
                started = true;
            }
            return numbers;
        });
    }

    /**
     * 落在整行之上，读各个整行（谱身可能由其中的记谱法附件画出）、行首列各声部的参照主体与只挂在行首列上的附件；
     * 还读行结构，横向固定在页边：行首的主体或框后置横移时，小节号不跟着离开页边
     */
    reads(lines: readonly LineView[], context: LayoutContext) {
        const starts = this.startsOf(lines, context);
        return lines.flatMap((view): AttachmentRead[] => {
            const [first] = view.columns;
            if (!first) return [view];
            return [view, { line: view.index, track: first[0].node.track }, ...first.map(host => referenceOf(view, host).node), ...starts.get(view.index) ?? []];
        });
    }

    createGeometry(context: AttachmentLayoutContext): AttachmentGeometry {
        const { line } = context;
        const number = this.numbersOf(context).get(line);
        if (number === undefined) return { regions: [], paint() {} };
        const page = context.pageOfLine(line);
        const firstCol = context.lines[line].columns[0];
        // 选取行首列中视觉轴最靠上的宿主，确保小节号只挂在最顶层声部上方。
        // 这里不用捕获 context 的回调：同一作用域里的闭包共享环境，返回的 paint 会因此挂住本轮的上下文
        let topHost = firstCol[0];
        for (const host of firstCol) if (context.getVisualAxis(host.node.track) < context.getVisualAxis(topHost.node.track)) topHost = host;
        const ref = referenceOf(context.lines[line], topHost);
        const fontSize = sizeOf(ref.node);
        const port = topHost.ports["system.left"];
        const style: TextStyle = {
            fontSize: fontSize * 0.5,
            fontFamily: page.numberingFont,
            textAlign: port ? "center" : "right",
            fill: "#000",
        };
        // 仅将模板中的首个 1 替换为当前小节序号
        const text = page.barNumbering.replace("1", String(number));
        const metrics = context.textMeasurer.measureText(text, style);
        const x = port ? topHost.box.x + port.x : page.marginLeft - fontSize * 0.15;
        // 没有声明谱表时按单行字身估计上沿
        const staffTop = context.staffExtent(ref.node.track)?.top ?? ref.box.y + ref.box.visualAxis - fontSize * 0.5;
        // 有连谱号时落在它与谱表上沿之上，否则还要高过最上方声部的首个内容
        let connectorTop = Infinity;
        for (const attachment of this.startsOf(context.lines, context).get(line) ?? []) {
            for (const region of context.geometryOf(attachment)?.regions ?? []) connectorTop = Math.min(connectorTop, region.y);
        }
        const y = Math.min(staffTop, connectorTop < Infinity ? connectorTop : ref.box.y) - fontSize * 0.04;
        const region = { x: port ? x - metrics.w / 2 : x - metrics.w, y: y - metrics.baseline, w: metrics.w, h: metrics.baseline };
        return {
            regions: [region],
            paint(painter: Painter) { painter.drawText(text, x, y, style); },
        };
    }
}

/**
 * 按需登记行首小节号：收尾时只记下每小节首个有内容的列及其序号，哪些位于行首由布局决定
 *
 * 小节边界仅在正时值事件之后遇到 MERGE_KEY_ANCHOR 时推进（兼容 @rest 补入的虚拟边界，且曲首 |: 不多计）；
 * 若上一行末尾未写小节线，当前小节跨行延续，新行行首不是小节首列，不重复标号。
 */
export function registerBarNumbers(result: LoweringResult) {
    const measureFirst = new Map<TemporalNodeBase, number>();
    const measureStart = new Fraction();
    let measureNumber = 1;
    let measureRecorded = false;

    for (const column of result.columns) {
        if (column.mergeKey === MERGE_KEY_ANCHOR) {
            if (column.t.compare(measureStart) > 0) {
                measureNumber++;
                measureStart.copyFrom(column.t);
                measureRecorded = false;
            }
        } else if (!measureRecorded && column.some(node => !node.T.isZero() && node.visual)) {
            for (const node of column) measureFirst.set(node, measureNumber);
            measureRecorded = true;
        }
    }
    // 端点落在同一列的必然同时
    const anchored = result.attachments.filter((attachment): attachment is LayoutAttachment =>
        isLayoutAttachment(attachment) && !!attachment.endPoints?.length && attachment.endPoints.every(node => node.t.equals(attachment.endPoints![0].t)));
    result.attachments.push(new BarNumberAttachment(measureFirst, anchored));
}
