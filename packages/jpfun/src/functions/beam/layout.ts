import {
    MERGE_KEY_ANCHOR,
    isVisualTemporalNode,
    type TemporalNodeBase,
    type VisualTemporalNode,
} from "../temporal.js";
import { ErrorDiagnostic } from "../../diagnostic.js";
import type { SourceSpan } from "../../parser/types.js";
import type { Painter } from "../../render/types.js";
import type {
    HorizontalLineView,
    LayoutAttachment,
    LayoutRegion,
    LayoutPrepareContext,
    AttachmentLayoutContext,
} from "../../layout/types.js";
import type { LoweringAttachment } from "../../lowering/types.js";
import {
    claimDivLine,
    divLinePortName,
    divLineRuns,
    divLineWidth,
} from "../div/index.js";

/** 显式和自动分组共享同一个几何对象 */
export function createBeamLayoutAttachment(
    endPoints: TemporalNodeBase[],
    explicit: boolean,
    sourceSpan: SourceSpan,
): LayoutAttachment {
    return new BeamLayoutAttachment(endPoints, explicit, sourceSpan);
}

/** 自动连梁避开已被显式连梁占用的端点 */
export function collectExplicitBeamEndpoints(
    attachments: readonly LoweringAttachment[],
): Set<TemporalNodeBase> {
    const result = new Set<TemporalNodeBase>();
    for (const attachment of attachments) {
        if (!(attachment instanceof BeamLayoutAttachment) || !attachment.explicit) continue;
        for (const endpoint of attachment.endPoints) result.add(endpoint);
    } return result;
}

class BeamLayoutAttachment implements LayoutAttachment {
    readonly kind = "beam";
    layer = "foreground" as const;

    readonly endPoints: TemporalNodeBase[];
    readonly explicit: boolean;
    readonly sourceSpan: SourceSpan;
    /** 端点字号不随布局变化，装饰尺寸可以一次算定 */
    private readonly fontSize: number;
    private readonly strokeWidth: number;

    constructor(endPoints: TemporalNodeBase[], explicit: boolean, sourceSpan: SourceSpan) {
        this.endPoints = endPoints;
        this.explicit = explicit;
        this.sourceSpan = sourceSpan;
        this.fontSize = endPoints.reduce(
            (size, endpoint) => isVisualTemporalNode(endpoint) ? Math.max(size, endpoint.ast.size) : size,
            0,
        );
        this.strokeWidth = divLineWidth(this.fontSize);
    }

    /**
     * 显式连梁只连同轨、同行的相邻主体（可跨小节线）；div 生成的连梁不能跨行。
     * 同一 beam 组内直接相邻的元素使用更短的自然弹簧间距
     */
    prepareHorizontal(lines: HorizontalLineView[], { lineOf }: LayoutPrepareContext) {
        let left: VisualTemporalNode | undefined;
        for (const node of this.endPoints) {
            if (!isVisualTemporalNode(node)) continue;
            if (left) {
                const line = lineOf(left);
                const index = lines[line].trackIndexOf(left);
                const run = lines[line].trackRuns.get(left.track);
                if (this.explicit) {
                    let next = index + 1;
                    while (run?.[next]?.mergeKey === MERGE_KEY_ANCHOR && run[next].T.isZero()) next++;
                    if (index < 0 || (left.mergeKey === MERGE_KEY_ANCHOR && left.T.isZero()) || run?.[next] !== node) throw new ErrorDiagnostic(
                        "E_NON_ADJACENT_BEAM",
                        "@beam 的端点必须按时间顺序连接同一轨道、同一谱面行中的相邻可见元素（可跨小节线）",
                        this.sourceSpan,
                    );
                } else if (lineOf(node) !== line) throw new ErrorDiagnostic(
                    "E_DIV_CROSS_LINE",
                    "@div 内连成一组的减时线不能跨越谱面行",
                    this.sourceSpan,
                );
                if (index >= 0 && run?.[index + 1] === node) {
                    left.springConfig.alpha_R! *= 0.8;
                    node.springConfig.alpha_L! *= 0.8;
                }
            }
            left = node;
        }
    }

    createGeometry({ lineOf }: AttachmentLayoutContext) {
        const available = this.endPoints.filter(isVisualTemporalNode);
        const regions: LayoutRegion[] = [];
        if (available.length >= 2) this.collectRegions(available, lineOf(available[0]), regions);
        return {
            regions,
            paint(painter: Painter) {
                for (const region of regions) {
                    painter.drawRect(region.x, region.y, region.w, region.h, { fill: "#000" });
                }
            },
        };
    }

    private collectRegions(available: VisualTemporalNode[], line: number, regions: LayoutRegion[]) {
        // 后置平移可能改变视觉顺序；同 x 时保留第一个起点、最后一个终点。
        const connect = (from: number, to: number, level?: number) => {
            const port = level === undefined ? undefined : divLinePortName(level, "left");
            const leftX = (node: VisualTemporalNode) => node.box.x + (port ? node.ports[port].x : node.box.anchor);
            let first = available[from], last = first;
            let startX = leftX(first), lastX = startX;
            for (let i = from + 1; i <= to; i++) {
                const node = available[i];
                const x = leftX(node);
                if (x < startX) { startX = x; first = node; }
                if (x >= lastX) { lastX = x; last = node; }
            }
            const endX = last.box.x + (level === undefined ? last.box.anchor : last.ports[divLinePortName(level, "right")].x);
            if (startX === endX) return;
            if (level !== undefined) {
                for (let i = from; i <= to; i++) claimDivLine(available[i], level);
            }
            const y = first.box.y + (port ? first.ports[port].y : first.box.h + this.fontSize * 0.12);
            regions.push({
                x: Math.min(startX, endX), y: y - this.strokeWidth / 2,
                w: Math.abs(endX - startX), h: this.strokeWidth,
                line, track: first.track,
            });
        };
        for (const { level, from, to } of divLineRuns(available)) connect(from, to, level);
        // 显式关系也允许两个端点都没有减时线端口。
        if (!regions.length && this.explicit) connect(0, available.length - 1);
    }
}