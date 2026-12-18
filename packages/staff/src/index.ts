import type { NotationFactory } from "jpfun";
import { buildModel, graceVoices, isStaffNode } from "./model.js";
import { staffPainter } from "./painters.js";
import { staffRelations } from "./relations.js";

export { staffOverJianpu } from "./overlay.js";

/**
 * 五线谱记谱法：`compileScore(source, { notation: staff })`
 *
 * 同一分部（Track.part）的声部画进一套五线、共用一行，谱面元素与它们的复合体改画成五线谱，其余主体与附件沿用简谱画法
 */
export const staff: NotationFactory = (lowering, context) => {
    const model = buildModel(lowering, context.lineOf);
    const { staffOf } = model;
    context.scratch(staffPainter, () => model);
    const { attachments, relation, staffExtent } = staffRelations(model);
    const engraved = new Set([...model.items.keys()].map(node => node.track));
    return {
        // 并入行首记号的调号与拍号画在行首记号里，没有自己的主体
        host: node => model.absorbed.has(node) ? null : staffOf(node.track) && isStaffNode(node) ? staffPainter : undefined,
        relation,
        attachments,
        // 同一谱表的声部画进一行，倚音块里的分声部画进宿主的那套五线；只有文字等非声部内容的分支照旧另起一行
        sameRow(member) {
            const voices = staffOf(member)?.voices;
            if (!voices) return false;
            return voices.includes(member) ? voices.includes(member.parent!) : engraved.has(member) && !!graceVoices(member);
        },
        staffExtent,
    };
};