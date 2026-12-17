import type { TemporalNodeBase } from "../functions/temporal.js";
import type { Extent, Track } from "../lowering/track.js";
import type { LoweringResult } from "../lowering/types.js";
import { isLayoutAttachment } from "./types.js";
import type { AttachmentLayoutContext, HostPainter, LayoutAttachment, LayoutContext } from "./types.js";

/**
 * 附件的画法；附件自身就是默认实现
 *
 * 画法整体替换默认画法：附件自己的 reserve、prepareHorizontal 与 reads（如连音线在端点上方的留白、连谱号发布的 system.left）都不再生效，
 * 要沿用就显式绑定方法；不生成几何的画法（如 {}）即不画这个附件，也不占框架
 */
export type AttachmentPainter = Partial<Pick<LayoutAttachment, "reserve" | "prepareHorizontal" | "reads" | "createGeometry">>;

/**
 * 记谱法：一次排版对默认画法的覆盖
 *
 * 节点与附件自身就是默认画法（简谱），未覆盖的部分沿用默认；主体不画的装饰由它的画法从 host.addon 中去掉。
 * 语义（端点、平移、测量顺序、身份）始终留在 lowering 结果上，记谱法只决定怎么画。
 * 工厂每次排版调用一次，拿到 lowering 结果与本轮上下文（此时还没有主体），闭包就是本轮状态；同一份 lowering 结果可以按不同记谱法各排一次。
 * 主体画法随排版结果存活，不应捕获本轮状态，它要用的本轮数据放进 context.scratch
 */
export interface Notation {
    /**
     * 主体画法，undefined 沿用节点；接管复合体时仍经 context.hostOf 为成员建主体，成员的画法同样由这里决定。
     * null 表示这个节点画在别处、没有自己的主体（如五线谱并入行首记号的调号与拍号）：不占正文的列与行，范围与包围都只算其余的主体；
     * 节点仍查得到一个零尺寸的主体，最后落在本行其后第一个主体的锚点上（行尾时为其前一个）
     */
    host?(node: TemporalNodeBase): HostPainter | null | undefined;
    /** 附件画法，undefined 沿用附件；依赖这个附件的查询读到新几何 */
    relation?(attachment: LayoutAttachment): AttachmentPainter | undefined;
    /** 记谱法自有的附件（谱线、连梁等），同一框架里先于文档附件测量，后者因此能避让它们 */
    readonly attachments?: readonly LayoutAttachment[];
    /** 记谱法自有、叠在文档附件之上的附件（如简谱上方的五线谱），同一框架里在文档附件之后测量 */
    readonly overlays?: readonly LayoutAttachment[];
    /**
     * 声部在谱面行 context.line 上的谱身上下沿（与主体 box 同一坐标系）：连谱号贴齐它，行首小节号落在它之上；本行不为它画谱表时为 undefined，按简谱的单行字身估计
     * 在附件测量这一行时调用：谱身由记谱法附件定位时（如叠在简谱上方的五线谱），读谱身的附件（读整行的小节号、连谱号）在它之后测量，按它已定的高度给出
     */
    staffExtent?(track: Track, context: AttachmentLayoutContext): Readonly<Extent> | undefined;
    /**
     * 分组成员是否并入宿主所在的行，缺省各轨各成一行。并入的成员与宿主共用视觉轴，
     * 每列的左右占用与纵向占用合在一起互相避让；成员自己的分组仍以它为锚由分组排列。
     * 例如五线谱把同一分部（Track.part）的声部画进一套五线
     */
    sameRow?(member: Track): boolean;
}

export type NotationFactory = (lowering: LoweringResult, context: LayoutContext) => Notation;

/** 本轮解析好的记谱法 */
export type BoundNotation = ReturnType<typeof bindNotation>;

/** 解析本轮记谱法；不传工厂时各项都是默认画法 */
export function bindNotation(lowering: LoweringResult, context: LayoutContext, factory?: NotationFactory) {
    const notation = factory?.(lowering, context) ?? {};
    const rows = new Map<Track, Track>();
    const rowOf = (track: Track): Track => {
        let row = rows.get(track);
        if (!row) {
            const { parent } = track;
            // 只有分组成员会并入，倚音私有轨这类不在分组里的子轨是子域的根
            const merged = parent?.groups.some(group => group.members.includes(track)) && notation.sameRow!(track);
            rows.set(track, row = merged ? rowOf(parent!) : track);
        }
        return row;
    };

    return {
        staffExtent: (track: Track, context: AttachmentLayoutContext) => notation.staffExtent?.(track, context),
        /** 轨道所在的行，以行首轨代表，见 Notation.sameRow */
        rowOf: notation.sameRow ? rowOf : (track: Track) => track,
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