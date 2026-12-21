import type { TemporalNodeBase } from "../functions/temporal.js";
import type { Extent, Track } from "../lowering/track.js";
import type { LoweringResult } from "../lowering/types.js";
import { isLayoutAttachment } from "./types.js";
import type { AttachmentLayoutContext, HostPainter, LayoutAttachment, LayoutContext } from "./types.js";

/** 附件的画法，附件自身就是默认实现；替换时附件自己的方法都不再生效，要沿用就显式绑定。不生成几何的画法（如 {}）即不画 */
export type AttachmentPainter = Partial<Pick<LayoutAttachment, "reserve" | "prepareHorizontal" | "reads" | "createGeometry">>;

/**
 * 记谱法：一次排版对默认画法（简谱，即节点与附件自身）的覆盖，只决定怎么画，语义留在 lowering 结果上。
 * 工厂每次排版调用一次，闭包就是本轮状态
 */
export interface Notation {
    /**
     * 主体画法，undefined 沿用节点。null 表示节点画在别处（如五线谱并入行首记号的调号）：不占列，
     * 仍查得到一个零尺寸的主体，横排后与交付时落在本行其后（行尾时为其前）第一个主体的锚点上
     */
    host?(node: TemporalNodeBase): HostPainter | null | undefined;
    /** 附件画法，undefined 沿用附件；依赖这个附件的查询读到新几何 */
    relation?(attachment: LayoutAttachment): AttachmentPainter | undefined;
    /** 记谱法自有的附件（谱线、连梁等），同一框架里先于文档附件测量，后者因此能避让它们 */
    readonly attachments?: readonly LayoutAttachment[];
    /** 记谱法自有、叠在文档附件之上的附件（如简谱上方的五线谱），同一框架里在文档附件之后测量 */
    readonly overlays?: readonly LayoutAttachment[];
    /**
     * 声部在谱面行 context.line 上的谱身上下沿，供连谱号、行首小节号对齐；undefined 时按简谱的单行字身估计。
     * 在附件测量时调用，谱身由记谱法附件定位时读它的附件在其后测量
     */
    staffExtent?(track: Track, context: AttachmentLayoutContext): Readonly<Extent> | undefined;
    /** 分组成员是否并入宿主所在的行（缺省各成一行）：与宿主共用视觉轴、互相避让，如五线谱把同一分部的声部画进一套五线 */
    sameRow?(member: Track): boolean;
}

export type NotationFactory = (lowering: LoweringResult, context: LayoutContext) => Notation;

/** 本轮解析好的记谱法 */
export type BoundNotation = ReturnType<typeof bindNotation>;

/** 解析本轮记谱法；不传工厂时各项都是默认画法 */
export function bindNotation(lowering: LoweringResult, context: LayoutContext, factory?: NotationFactory) {
    const notation = factory?.(lowering, context) ?? {};
    const { sameRow } = notation;
    const rows = sameRow ? new Map<Track, Track>() : undefined;
    const rowOf = (track: Track): Track => {
        let row = rows!.get(track);
        if (!row) {
            const { parent } = track;
            // 只有分组成员会并入，倚音私有轨这类不在分组里的子轨是子域的根
            const merged = parent?.groups.some(group => group.members.includes(track)) && sameRow!(track);
            rows!.set(track, row = merged ? rowOf(parent!) : track);
        }
        return row;
    };

    return {
        staffExtent: (track: Track, context: AttachmentLayoutContext) => notation.staffExtent?.(track, context),
        /** 轨道所在的行，以行首轨代表，见 Notation.sameRow */
        rowOf: sameRow ? rowOf : (track: Track) => track,
        /** 横向求解使用的同行归并函数；记谱法未声明 sameRow 时省略，避免收集包络轨 */
        sameRowOf: sameRow ? rowOf : undefined,
        /** 依登记顺序给出本轮要测量的附件与画法：记谱法自有的、文档的、叠在上方的 */
        eachAttachment(visit: (attachment: LayoutAttachment, painter: AttachmentPainter) => void) {
            for (const attachment of notation.attachments ?? []) visit(attachment, attachment);
            for (const attachment of lowering.attachments) {
                if (isLayoutAttachment(attachment)) visit(attachment, notation.relation?.(attachment) ?? attachment);
            }
            for (const attachment of notation.overlays ?? []) visit(attachment, attachment);
        },
        /** 只为可见节点建主体，它们都实现了 prepareLayout；null 见 Notation.host */
        hostPainter: (node: TemporalNodeBase): HostPainter | null => {
            const painter = notation.host?.(node);
            return painter === undefined ? node as HostPainter : painter;
        },
    };
}