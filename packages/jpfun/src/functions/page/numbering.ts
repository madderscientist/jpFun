import type { LoweringResult } from "../../lowering/types.js";
import { columnBreak, isPageStart } from "../../layout/page.js";
import { MERGE_KEY_ANCHOR, type TemporalNodeBase } from "../temporal.js";
import type { AttachmentGeometry, AttachmentLayoutContext, LayoutAttachment } from "../../layout/types.js";
import type { Painter, TextStyle } from "../../render/types.js";
import type { SourceSpan } from "../../parser/types.js";
import { Fraction } from "../../fraction.js";

/** 页码字号，同时也是放得下页码所需的最小下边距 */
export const PAGE_NUMBER_FONT_SIZE = 16;
const PAGE_NUMBER_STYLE: TextStyle = { fontSize: PAGE_NUMBER_FONT_SIZE, textAlign: "center", fill: "#606060" };

/** 单个 1 取当前页；多个 1 中最后一个取总页数，其余取当前页 */
function formatPageNumber(pattern: string, current: number, total: number): string {
    const last = pattern.lastIndexOf("1");
    const hasTotal = pattern.indexOf("1") !== last;
    return pattern.replace(/1/g, (_, index: number) => String(hasTotal && index === last ? total : current));
}

/** 浮在每页下边距带里的页码，不属于任何谱面行，因此不申报 Track 占用 */
class PageNumberAttachment implements LayoutAttachment {
    readonly kind = "page-number";
    readonly layer = "foreground" as const;

    constructor(readonly sourceSpan: SourceSpan) {}

    createGeometry(context: AttachmentLayoutContext): AttachmentGeometry {
        const marks = context.pages.flatMap(({ bounds: page, config }, index) => {
            if (!config.numbering) return [];
            const style = { ...PAGE_NUMBER_STYLE, fontFamily: config.numberingFont };
            const text = formatPageNumber(config.numbering, index + 1, context.pages.length);
            const { w, h, baseline } = context.textMeasurer.measureText(text, style);
            const center = page.y + page.h - config.marginBottom / 2;
            return [{ text, x: page.x + page.w / 2, y: center - h / 2 + baseline, w, h, baseline, style }];
        });
        return {
            regions: marks.map(({ x, y, w, h, baseline }) => ({ x: x - w / 2, y: y - baseline, w, h })),
            paint(painter) {
                for (const mark of marks) painter.drawText(mark.text, mark.x, mark.y, mark.style);
            },
        };
    }
}

/** 取首个生效且启用页码的页首作为源码位置 */
export function registerPageNumbers(result: LoweringResult) {
    for (const column of result.columns) {
        const boundary = columnBreak(column);
        if (boundary && isPageStart(boundary) && boundary.config.numbering) {
            result.attachments.push(new PageNumberAttachment(boundary.sourceSpan));
            return;
        }
    }
}

/**
 * 每行行首的小节号附件
 *
 * 多声部行首锚定在连谱号细竖线正上方居中（通过首声部名称宿主发布的 bar.number 端口）；
 * 单声部行首无连谱号时统一右对齐到版心左边界 originX 外侧，保证各行纵向对齐且不压住行首升降号或记号。
 */
class BarNumberAttachment implements LayoutAttachment {
    readonly kind = "bar-number";
    readonly layer = "foreground" as const;
    readonly sourceSpan = undefined;

    constructor(private readonly measureFirst: ReadonlyMap<TemporalNodeBase, number>) {}

    /** 首个有内容的行不标号，其后各行只在行首恰为小节首列时标号 */
    private collectItems({ lines, pageOfLine }: AttachmentLayoutContext) {
        const items: { line: number; number: number }[] = [];
        let started = false;
        for (const { index, columns } of lines) {
            const first = columns.find(column => column.some(host => !host.T.isZero()));
            if (!first) continue;
            const number = this.measureFirst.get(first[0].node);
            if (started && number !== undefined && pageOfLine(index).barNumbering) items.push({ line: index, number });
            started = true;
        }
        return items;
    }

    createGeometry(context: AttachmentLayoutContext): AttachmentGeometry {
        const draws = this.collectItems(context).map(({ line, number }) => {
            const page = context.pageOfLine(line);
            const firstCol = context.lines[line].columns[0];
            // 选取行首列中视觉轴最靠上的宿主，确保小节号只挂在最顶层声部上方
            const topHost = firstCol.reduce((top, host) =>
                context.getVisualAxis(line, host.track) < context.getVisualAxis(line, top.track) ? host : top);
            // 字号与高度参照该声部首个有时值的主体，避免行首零时值的文字、记号等使小节号变小或错位
            const ref = context.lines[line].trackRuns.get(topHost.track)?.find(host => !host.T.isZero()) ?? topHost;
            const fontSize = ref.size;
            const port = topHost.ports["bar.number"];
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
            const staffTop = context.staffExtent(ref.track)?.top ?? -fontSize * 0.5;
            const topY = port
                ? topHost.box.y + port.y
                : Math.min(ref.box.y, context.getVisualAxis(line, ref.track) + staffTop);
            const baselineY = topY - fontSize * 0.04;
            return {
                text,
                x,
                y: baselineY,
                style,
                region: {
                    x: port ? x - metrics.w / 2 : x - metrics.w,
                    y: baselineY - metrics.baseline,
                    w: metrics.w,
                    h: metrics.baseline,
                    line,
                    track: topHost.track,
                },
            };
        });

        return {
            regions: draws.map(draw => draw.region),
            paint(painter: Painter) {
                for (const draw of draws) painter.drawText(draw.text, draw.x, draw.y, draw.style);
            },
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
    result.attachments.push(new BarNumberAttachment(measureFirst));
}
