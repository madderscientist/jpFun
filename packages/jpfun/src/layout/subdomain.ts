import type { Extent, Track } from "../lowering/track.js";
import type { TemporalNodeBase } from "../functions/temporal.js";
import type { LoweringAttachment } from "../lowering/types.js";
import { placeLocalLine, prepareLocalLine, type LocalLine } from "./horizontal.js";
import {
    attachmentContext,
    isDisplaced,
    placeAndMeasure,
    translateGeometry,
    type AttachmentDomain,
    type AttachmentItem,
    type AttachmentLookup,
    type Displacement,
} from "./measure.js";
import { DEFAULT_PAGE_CONFIG } from "./page.js";
import { liftInto } from "./range.js";
import { isLayoutAttachment } from "./types.js";
import type {
    AttachmentGeometry,
    HorizontalLineView,
    LayoutAttachment,
    LayoutHost,
    LayoutPoint,
    LayoutPrepareContext,
    SubdomainLayout,
} from "./types.js";
import { includeHostExtent, ROW_GAP_RATIO, solveVerticalAxes, type VerticalSolution } from "./vertical.js";

/** 块内测得的几何及当时参照成员的位置 */
interface BlockSnapshot {
    geometry: AttachmentGeometry;
    position: LayoutPoint;
}

/** 子域附件随块平移，块的位移由参照成员的当前位置与快照之差给出 */
interface SubdomainItem {
    reference: LayoutHost;
    paint: BlockSnapshot;
    /** 占用测量使用布局位置下的快照；没有后置平移时与 paint 相同 */
    layout: BlockSnapshot;
}

/**
 * 本轮的子域调度：复合体准备主体时调用 layout 排好内部块
 *
 * 内容附件跟随声明位置，关系附件跟随端点；内层子域先准备，因此先认领。
 * 认领的附件保留块内几何，外层经 lookup 取得随块平移后的结果。
 */
export function createSubdomains(
    attachments: readonly LayoutAttachment[],
    displaced: readonly TemporalNodeBase[],
    painterOf: AttachmentDomain["painterOf"],
) {
    const order = new Map(attachments.map((attachment, index) => [attachment, index]));
    const relations = groupRelations(attachments);
    const items = new Map<LayoutAttachment, SubdomainItem>();
    // 块内（含内层块）有平移的复合体：外层可能依赖它的附件，也要分开测量布局与绘制
    const displacedBlocks: TemporalNodeBase[] = [];
    const lookup: AttachmentLookup = (attachment, layoutOnly = false) => {
        const item = items.get(attachment);
        return item && moveSubdomainItem(item, layoutOnly);
    };

    function layout(
        context: LayoutPrepareContext,
        owner: TemporalNodeBase,
        columns: readonly (readonly LayoutHost[])[],
        root: Track,
        declared: readonly LoweringAttachment[],
    ): SubdomainLayout {
        const line = prepareLocalLine(columns, context);
        const members = columns.flat();
        const memberSet = new Set(members.map(member => member.node));
        const within = (node: TemporalNodeBase) => {
            for (let host: TemporalNodeBase | undefined = node; host && host !== owner; host = host.foldedInto) {
                if (memberSet.has(host)) return true;
            }
            return false;
        };
        // 被记谱法丢弃的附件不在 order 中
        const own = declared.filter(isLayoutAttachment).filter(attachment => !attachment.endPoints?.length && order.has(attachment));
        for (const relation of relations.get(owner) ?? []) {
            if (!items.has(relation) && relation.endPoints!.every(within)) own.push(relation);
        }
        own.sort((left, right) => order.get(left)! - order.get(right)!);
        const nodes = displaced.filter(within);
        const layoutOnly = nodes.length > 0 || own.some(isDisplaced) || displacedBlocks.some(within);
        if (layoutOnly) displacedBlocks.push(owner);
        const block = layoutSubdomainBlock(members, line, root, own, context, lookup, painterOf,
            { hosts: nodes.map(context.hostOf), layoutOnly });
        own.forEach((attachment, index) => items.set(attachment, block.items[index]));
        return { width: block.width, height: block.height, positions: block.positions };
    }

    return { layout, lookup, claimed: (attachment: LayoutAttachment) => items.has(attachment) };
}

/**
 * 按正文规则排版子域，坐标以块的左上角为原点
 *
 * 与正文行共用 placeAndMeasure：沿 root 的 Track 树求轴放置，按登记顺序测量附件，
 * 附件扩张占用时按需重排，最后施加块内的后置平移。positions 是放置时写入的块内布局位置，不含后置平移
 */
function layoutSubdomainBlock(
    members: readonly LayoutHost[],
    line: LocalLine,
    root: Track,
    attachments: readonly LayoutAttachment[],
    context: LayoutPrepareContext,
    lookup: AttachmentLookup,
    painterOf: AttachmentDomain["painterOf"],
    displacement: Displacement,
): { width: number; height: number; positions: LayoutPoint[]; items: SubdomainItem[] } {
    const { view } = line;
    const views: HorizontalLineView[] = [];
    views[view.index] = view;
    for (const attachment of attachments) painterOf(attachment).prepareHorizontal?.(views, context);
    const width = placeLocalLine(line);

    const hostExtents = new Map<Track, Extent>();
    let gap = 0;
    for (const member of members) {
        includeHostExtent(hostExtents, member);
        gap = Math.max(gap, member.size * ROW_GAP_RATIO);
    }
    const domain: AttachmentDomain = { hostExtents: i => i === view.index ? hostExtents : undefined, views, lift: liftInto(root), painterOf };

    const positions = members.map(member => ({ x: member.box.x, y: 0 }));
    let solved!: VerticalSolution;
    const localPage = { ...DEFAULT_PAGE_CONFIG, width, marginLeft: 0, marginRight: 0 };
    const blockContext = attachmentContext(context, domain, { pageOfLine: () => localPage, pages: [] },
        (_line, track) => solved.axes.get(track) ?? 0);
    const { items, layoutItems } = placeAndMeasure(domain, reserved => {
        solved = solveVerticalAxes(hostExtents, root, gap, context.scratch, reserved[view.index]);
        members.forEach((member, index) => {
            member.box.y = positions[index].y = solved.axes.get(member.track)! - member.box.visualAxis;
            member.painter.onPlaced?.(member);
        });
        return blockContext;
    }, attachments, lookup, displacement, true);

    // 以首个成员为参照：布局快照就是它的块内位置，绘制快照取平移后的位置
    const reference = members[0];
    const painted = { x: reference.box.x, y: reference.box.y };
    return {
        width,
        height: solved.height,
        positions,
        items: items.map(({ geometry }, index) => {
            const paint = { geometry, position: painted };
            const layout = layoutItems ? { geometry: layoutItems[index].geometry, position: positions[0] } : paint;
            return { reference, paint, layout };
        }),
    };
}

/**
 * 关系附件按首端点所在的各层复合体建立候选索引，由内到外逐层登记
 *
 * 端点都在正文的附件不进索引；子域从这里取候选，再认领端点全部落在自己成员上的关系，不论它写在哪里
 */
function groupRelations(attachments: readonly LayoutAttachment[]) {
    const groups = new Map<TemporalNodeBase, LayoutAttachment[]>();
    for (const attachment of attachments) {
        for (let owner = attachment.endPoints?.[0]?.foldedInto; owner; owner = owner.foldedInto) {
            const group = groups.get(owner);
            if (group) group.push(attachment);
            else groups.set(owner, [attachment]);
        }
    }
    return groups;
}

/** 子域是刚性块：按参照成员的位移平移块内测得的几何 */
function moveSubdomainItem({ reference, paint, layout }: SubdomainItem, layoutOnly = false): AttachmentItem {
    const { geometry, position } = layoutOnly ? layout : paint;
    const dx = reference.box.x - position.x;
    const dy = reference.box.y - position.y;
    return { geometry: dx === 0 && dy === 0 ? geometry : translateGeometry(geometry, dx, dy) };
}
