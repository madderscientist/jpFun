import {
    MERGE_KEY_ANCHOR,
    type TemporalNodeBase,
} from "../temporal.js";
import type { LoweringResult } from "../../lowering/types.js";
import { Fraction } from "../../fraction.js";
import type { SourceSpan } from "../../parser/types.js";
import {
    getDivOwner,
    type DivNode,
} from "../div/index.js";
import { meterChangeAt } from "../meter/index.js";
import { BeamLayoutAttachment, hasExplicitBeam } from "./layout.js";

interface AutoBeamGroup {
    nodes: TemporalNodeBase[];
    beat: number;
    endTime: Fraction;
}

/** 按最外层 div 作用域收集可见事件，顺序与最终时间列一致 */
function collectDivScopes(result: LoweringResult): Map<DivNode, TemporalNodeBase[]> {
    const scopes = new Map<DivNode, TemporalNodeBase[]>();
    for (const column of result.columns) {
        for (let i = 0; i < column.length; i++) {
            const node = column[i];
            if (!node.visual) continue;
            const owner = getDivOwner(node);
            if (!owner) continue;
            const nodes = scopes.get(owner);
            if (nodes) nodes.push(node);
            else scopes.set(owner, [node]);
        }
    } return scopes;
}

/** 子域给出自己的范围；正文覆盖端点所在的最外层 div，作用域连梁跨行时也指向这个 div */
function createAutoBeam(nodes: TemporalNodeBase[], span?: SourceSpan) {
    if (span) return new BeamLayoutAttachment(nodes, false, span);
    let start = Infinity;
    let end = -Infinity;
    for (const node of nodes) {
        const owner = getDivOwner(node)!;
        start = Math.min(start, node.ast.sourceSpan.start, owner.sourceSpan.start);
        end = Math.max(end, node.ast.sourceSpan.end, owner.sourceSpan.end);
    }
    return new BeamLayoutAttachment(nodes, false, { start, end });
}

/** 同一作用域内部按轨道连接，手工 beam 端点和局部断点只截断所在轨；跨行由布局报错 */
export function* scopeBeams(
    nodes: readonly TemporalNodeBase[],
    local?: { span: SourceSpan; breakAt(node: TemporalNodeBase): boolean },
) {
    if (nodes.length < 2) return;
    const active = new Map<TemporalNodeBase["track"], TemporalNodeBase[]>();
    // 子域按各段的起音顺序交付；正文 div 遇到显式梁就地收尾
    const ordered: TemporalNodeBase[][] | undefined = local ? [] : undefined;
    for (const node of nodes) {
        const segment = active.get(node.track);
        if (hasExplicitBeam(node) || local?.breakAt(node)) {
            active.delete(node.track);
            if (!local && segment && segment.length >= 2) yield createAutoBeam(segment);
        } else if (segment) {
            segment.push(node);
        } else {
            const start = [node];
            active.set(node.track, start);
            ordered?.push(start);
        }
    }
    for (const segment of ordered ?? active.values()) {
        if (segment.length >= 2) yield createAutoBeam(segment, local?.span);
    }
}

/**
 * 多个独立 div 的默认连接规则
 *
 * MuseScore 和 LilyPond 都以拍号的 beat structure 作为默认分组边界，并允许手工 beam 覆盖。
 * 随当前生效的 @meter 分拍（缺省或散板按四分音符，复拍子及 3/8 按三个分母单位，其余短分母按一个分母单位）。
 * 分组不跨轨道、换行或换页列、拍点、小节线、拍号变更、时间间隙、普通长事件、开关边界或显式 beam。
 */
function registerAdjacentBeams(
    result: LoweringResult,
    scopes: ReadonlyMap<DivNode, readonly TemporalNodeBase[]>,
) {
    const groups = new Map<TemporalNodeBase["track"], AutoBeamGroup>();
    const phaseStart = new Fraction();
    const beatTime = new Fraction();
    const beatDuration = new Fraction(1);
    let candidateDuration: Fraction | number = 1;

    const flush = (track: TemporalNodeBase["track"]) => {
        const group = groups.get(track);
        if (!group) return;
        groups.delete(track);
        if (group.nodes.length >= 2) result.attachments.push(createAutoBeam(group.nodes));
    };

    const flushAll = () => {
        for (const track of groups.keys()) flush(track);
    };

    for (const column of result.columns) {
        const isAnchor = column.mergeKey === MERGE_KEY_ANCHOR;
        let meter: ReturnType<typeof meterChangeAt>;
        let breaks = false;
        for (let i = 0; i < column.length; i++) {
            meter = meterChangeAt(column[i]) ?? meter;
            breaks ||= !!column[i].addon?.breakBefore;
        }
        if (breaks || meter || isAnchor) {
            flushAll();
            phaseStart.copyFrom(column.t);
        }
        if (meter) {
            const { numerator, denominator } = meter;
            if (numerator > 0 && denominator > 4) {
                beatDuration.set(denominator >= 8 && numerator % 3 === 0 ? 12 : 4, denominator);
            } else {
                beatDuration.set(1);
            }
            candidateDuration = beatDuration.compare(1) < 0 ? beatDuration : 1;
        }
        if (isAnchor) continue;

        for (let i = 0; i < column.length; i++) {
            const node = column[i];
            const owner = node.visual ? getDivOwner(node) : undefined;
            const isCandidate = node.visual
                && owner !== undefined
                && owner.autoBeamEnabled
                && scopes.get(owner)?.length === 1
                && node.T.compare(candidateDuration) < 0
                && !hasExplicitBeam(node);

            if (!isCandidate) {
                // 同轨可见元素必须打断相邻关系，即使它本身是零时长文本
                // 不可见的 set/key/tempo 等零时长状态不会打断
                if (node.visual || !node.T.isZero()) flush(node.track);
                continue;
            }

            beatTime.copyFrom(node.t).sub(phaseStart);
            const beat = Math.floor(
                beatTime.numerator * beatDuration.denominator / (beatTime.denominator * beatDuration.numerator),
            );
            const current = groups.get(node.track);
            if (!current || beat !== current.beat || !node.t.equals(current.endTime)) {
                flush(node.track);
                groups.set(node.track, {
                    nodes: [node],
                    beat,
                    endTime: node.t.clone().add(node.T),
                });
                continue;
            }

            current.nodes.push(node);
            current.endTime.copyFrom(node.t).add(node.T);
        }
    }

    flushAll();
}

/** 收尾时统一登记作用域连接和相邻自动连接，不修改时间流。 */
export function registerAutomaticBeams(result: LoweringResult) {
    const scopes = collectDivScopes(result);
    if (scopes.size === 0) return;
    for (const nodes of scopes.values()) {
        if (nodes.length < 2) continue;
        for (const beam of scopeBeams(nodes)) result.attachments.push(beam);
    }
    registerAdjacentBeams(result, scopes);
}