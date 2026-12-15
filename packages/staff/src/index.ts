import type { NotationFactory } from "jpfun";
import { ENGRAVING } from "./bravura.js";
import { buildModel, findStaves, isStaffNode, type StaffModel } from "./model.js";
import { staffPainter, type Score } from "./painters.js";
import { staffRelations } from "./relations.js";

/**
 * 五线谱记谱法：`compileScore(source, { notation: staff })`
 *
 * 有音符的轨道各成一行谱，谱面元素与它们的复合体改画成五线谱，其余主体与附件沿用简谱画法。
 * 谱表划分只依赖 lowering；五线谱语义要按本轮的行划分拆分时值，在首次准备主体时投影一次
 */
export const staff: NotationFactory = lowering => {
    const staffOf = findStaves(lowering);
    let model: StaffModel | undefined;
    const score: Score = { staffOf, model: lineOf => model ??= buildModel(lowering, staffOf, lineOf) };
    const painter = staffPainter(score);
    const { attachments, relation } = staffRelations(score);
    return {
        host: node => staffOf(node.track) && isStaffNode(node) ? painter : undefined,
        relation,
        attachments,
        // 谱表含外侧两条线的线宽，连谱号据此贯通
        staffExtent(track) {
            const staff = staffOf(track);
            if (!staff) return;
            const half = (2 + ENGRAVING.staffLineThickness / 2) * staff.space;
            return { top: -half, bottom: half };
        },
    };
};
