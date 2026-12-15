import {
    ArpeggioNode,
    BarNode,
    DashNode,
    DEFAULT_TONALITY,
    FoldNode,
    Fraction,
    GraceNode,
    KeyNode,
    MERGE_KEY_ANCHOR,
    MeterNode,
    NoteNode,
    RestNode,
    TupletNode,
    type GraceTemporal,
    type LayoutAttachment,
    type LineOf,
    type LoweringResult,
    type NoteTemporalNode,
    type TemporalNodeBase,
    type Track,
} from "jpfun";
import { CLEFS, keyAlter, keyOf, spell, type Clef } from "./pitch.js";
import { partition, writtenValue, type Duration } from "./rhythm.js";

export interface Staff {
    readonly track: Track;
    readonly clef: Clef;
    readonly space: number; // 一个间距的像素数，取首个音符字号的四分之一，五线谱高恰为一个字号
}

export interface Meter {
    readonly numerator: number;
    readonly denominator: number;
}

export interface Head {
    readonly note: TemporalNodeBase; // 来源音符，关系端点据此找到符头
    readonly position: number; // 相对中线的谱面位置，每格为 1，向上为正
    readonly alter?: number; // 实际升降的半音数，打击记号没有音高
    readonly accidental?: number; // 需要写出的升降，undefined 表示不写
    readonly color?: string;
}

/** scale 是相对谱表的字号比例，倚音小于 1 */
export interface Chord {
    readonly kind: "chord";
    readonly heads: readonly Head[];
    readonly duration: Duration;
    readonly scale: number;
    readonly grace: boolean;
    down: boolean;
    beam?: readonly TemporalNodeBase[]; // 所在的五线谱连梁组
}
/** duration 缺省表示整小节休止；hidden 只占位不绘制 */
export interface Rest { readonly kind: "rest"; readonly duration?: Duration; readonly hidden: boolean }
export interface Bar { readonly kind: "bar"; readonly type: number }
export interface MultiRest { readonly kind: "multirest"; readonly count: number; readonly width: number }
export type Body = Chord | Rest | Bar | MultiRest;
export interface KeyChange { readonly from: number; readonly to: number } // 升降号个数，升为正
/** 行中的调号或拍号变更；缺省的部分不变，散板不写拍号 */
interface Change { readonly key?: KeyChange; readonly meter?: Meter }
/** 一个节点要刻印的内容；没有内容的节点只占位 */
export interface Item { body?: Body; change?: Change }

/** 行首的谱号、调号与拍号；拍号只在开头或本行吸收了拍号变更时写出 */
interface Prefix { readonly fifths: number; readonly meter?: Meter }

/** 首尾都是绘制和弦的节点；heads 是 from 中被延长的符头下标 */
export interface Tie { readonly from: TemporalNodeBase; readonly to: TemporalNodeBase; readonly heads: readonly number[] }
export interface Slur { readonly from: TemporalNodeBase; readonly to: TemporalNodeBase }

export interface StaffModel {
    readonly items: ReadonlyMap<TemporalNodeBase, Item>;
    readonly prefixes: ReadonlyMap<number, Prefix>;
    /** 每条简谱连梁拆出的五线谱连梁组 */
    readonly beams: ReadonlyMap<LayoutAttachment, readonly (readonly TemporalNodeBase[])[]>;
    /** 键为所属连音线；null 是跨小节线或行拆分出的延音线 */
    readonly ties: ReadonlyMap<LayoutAttachment | null, readonly Tie[]>;
    readonly slurs: ReadonlyMap<LayoutAttachment, readonly Slur[]>;
}

type Fold = TemporalNodeBase & { readonly ast: FoldNode; readonly members: readonly TemporalNodeBase[] };
type Arpeggio = TemporalNodeBase & { readonly ast: ArpeggioNode; readonly host: TemporalNodeBase };

export const isFold = (node?: TemporalNodeBase): node is Fold => node?.ast instanceof FoldNode;
export const isGrace = (node?: TemporalNodeBase): node is GraceTemporal => node?.ast instanceof GraceNode;
export const isArpeggio = (node?: TemporalNodeBase): node is Arpeggio => node?.ast instanceof ArpeggioNode;
const isNote = (node: TemporalNodeBase): node is NoteTemporalNode => node.ast instanceof NoteNode;

const LEAVES = [NoteNode, DashNode, BarNode, RestNode, KeyNode, MeterNode] as const;
/** 谱面元素：直接刻进所属主体的墨迹 */
export const isLeaf = (node: TemporalNodeBase) => LEAVES.some(type => node.ast instanceof type);

const isWrapper = (node?: TemporalNodeBase): node is GraceTemporal | Arpeggio => isGrace(node) || isArpeggio(node);

/** 五线谱接管的节点：谱面元素，以及含谱面元素的复合体 */
export const isStaffNode = (node: TemporalNodeBase): boolean =>
    isLeaf(node) || isWrapper(node) || isFold(node) && node.members.some(isStaffNode);

/**
 * 画在内部主体上的复合体：倚音与琶音的宿主；折叠体包住的倚音、琶音或另一个和弦，
 * 如 `@grace(2, 3) _ $p`、`{1 ^ 3} _ $p`；折叠体自己的音并入内部的和弦，如 `1 ^ @grace(2, 3)`
 */
export const innerOf = (node: TemporalNodeBase): TemporalNodeBase | undefined => isWrapper(node) ? node.host
    : isFold(node) ? node.members.find(member => isWrapper(member) || isFold(member) && isStaffNode(member)) : undefined;

/** 绘制 node 所在和弦的节点：复合体落到内部主体，折叠体里的谱面元素随折叠体 */
export function ownerOf(node: TemporalNodeBase): TemporalNodeBase {
    const inner = innerOf(node);
    if (inner) return ownerOf(inner);
    return isLeaf(node) && isFold(node.foldedInto) ? ownerOf(node.foldedInto) : node;
}

/** 刻在谱面上的音符与整小节休止，倚音不计 */
const soundsOf = (node: TemporalNodeBase): TemporalNodeBase[] => isWrapper(node) ? soundsOf(node.host)
    : isFold(node) ? node.members.flatMap(soundsOf) : isNote(node) || node.ast instanceof RestNode ? [node] : [];

/** 倚音成员的 t 与宿主同步，先后取它在倚音内的局部起点 */
const startOf = (node: TemporalNodeBase) => (isGrace(node.foldedInto) && node.foldedInto.starts.get(node)) || node.t;

/**
 * 有音符或休止的列级轨各成一行谱，谱号按平均音高在高低音谱号间选择
 * 子域私有轨（倚音）沿父轨归入所在的谱表；只依赖 lowering，接管哪些主体因此在排版前就能确定
 */
export function findStaves(lowering: LoweringResult): (track: Track) => Staff | undefined {
    const columnTracks = new Set<Track>();
    const pitches = new Map<Track, { sum: number; count: number; size: number }>();
    for (const column of lowering.columns) {
        for (const node of column) {
            columnTracks.add(node.track);
            for (const sound of soundsOf(node)) {
                let entry = pitches.get(node.track);
                if (!entry) pitches.set(node.track, entry = { sum: 0, count: 0, size: (sound.ast as NoteNode | RestNode).size });
                const pitch = isNote(sound) && spell(sound);
                if (pitch) {
                    entry.sum += pitch.step;
                    entry.count++;
                }
            }
        }
    }
    const staves = new Map([...pitches].map(([track, { sum, count, size }]) => {
        const bass = count > 0 && sum / count < CLEFS.treble.middle - 6;
        return [track, { track, clef: bass ? "bass" : "treble", space: size / 4 } as Staff];
    }));
    const staffOf = (track: Track): Staff | undefined =>
        staves.get(track) ?? (columnTracks.has(track) || !track.parent ? undefined : staffOf(track.parent));
    return staffOf;
}

/** 小节线、换行与换拍之间的一段：时值只在段内合并；measure 是整小节的实际时值，用于识别整小节休止 */
interface Segment { readonly measure: MeterNode["measureDuration"] }
interface Piece { node: TemporalNodeBase; value: number; segment: Segment }
interface SoundEvent {
    heads?: Head[]; // 缺省为休止
    scale: number;
    grace: boolean;
    hidden: boolean;
    pieces: Piece[];
    last?: TemporalNodeBase; // 最后一段和弦的绘制节点
}

/** 连音线相邻两个端点之间的一段：同音且前后相接的是延音线，其余连续的段合成圆滑线 */
interface Link { readonly owner: LayoutAttachment; readonly from: TemporalNodeBase; readonly to: TemporalNodeBase; tied?: boolean }

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
}

/** 端点是单个音符时只连它的符头，是和弦、增时线等时连整个和弦 */
const covers = (end: TemporalNodeBase, head: Head) => !isNote(end) || head.note === end;

/** 最内层的连音：书写时值只在同一个连音括号内相加 */
function tupletOf({ ast }: TemporalNodeBase) {
    let parent = ast.parent;
    while (parent && !(parent instanceof TupletNode)) parent = parent.parent;
    return parent;
}

/** node 紧接事件的末段，才能延续同一个音 */
function adjacent(event: SoundEvent | undefined, node: TemporalNodeBase) {
    const last = event?.pieces.at(-1)!.node;
    return last !== undefined && startOf(last).clone().add(last.T).equals(startOf(node));
}

/** 从固化后的时间列投影出五线谱语义；只读 lowering，行划分取本轮排版 */
export function buildModel(lowering: LoweringResult, staffOf: (track: Track) => Staff | undefined, lineOf: LineOf): StaffModel {
    const items = new Map<TemporalNodeBase, Item>();
    const prefixes = new Map<number, Prefix>();
    const ties = new Map<LayoutAttachment | null, Tie[]>();
    const relations = (kind: string) => (lowering.attachments as LayoutAttachment[])
        .filter(attachment => attachment.kind === kind && attachment.endPoints?.length);
    const itemOf = (node: TemporalNodeBase) => {
        let item = items.get(node);
        if (!item) items.set(node, item = {});
        return item;
    };
    const chordAt = (node: TemporalNodeBase) => {
        const body = items.get(node)?.body;
        return body?.kind === "chord" ? body : undefined;
    };
    // 并入前一个音的增时线由那个音的绘制节点代表
    const merged = new Map<TemporalNodeBase, TemporalNodeBase>();
    const drawn = (node: TemporalNodeBase) => {
        const owner = ownerOf(node);
        return merged.get(owner) ?? owner;
    };

    const links = new Map<LayoutAttachment, Link[]>();
    const linksInto = new Map<TemporalNodeBase, Link[]>();
    for (const owner of relations("tie")) {
        const ends = owner.endPoints!;
        const list = ends.slice(1).map((to, i): Link => ({ owner, from: ends[i], to }));
        links.set(owner, list);
        for (const link of list) push(linksInto, ownerOf(link.to), link);
    }

    let fifths = keyOf(DEFAULT_TONALITY).fifths;
    let prefix: Prefix | undefined; // 最近的行首
    // 本行各谱表在行首之后写出的调号；各声部各写一次的调号变更都要从自己谱表上的调号算起
    const shownFifths = new Map<Staff, number>();
    const signatureOf = (staff: Staff) => shownFifths.get(staff) ?? prefix!.fifths;
    let measure: MeterNode["measureDuration"];
    let pendingMeter: Meter | undefined;
    // 同一列的节点总在同一行
    let line = -1;
    let segment: Segment = { measure };
    // 各谱表本小节写出的临时记号，随小节线或写出的调号失效
    const memory = new Map<Staff, Map<number, number>>();
    const events = new Map<Track, SoundEvent>();
    // 书写的先后：倚音成员与宿主的 t 相同，端点排序看这里
    const order = new Map<TemporalNodeBase, number>();
    const piece = (node: TemporalNodeBase, value: number): Piece => {
        order.set(node, order.size);
        return { node, value, segment };
    };

    const lead = () => {
        if (prefixes.has(line)) return;
        for (const [staff, known] of memory) if (signatureOf(staff) !== fifths) known.clear();
        prefixes.set(line, prefix = { fifths, meter: pendingMeter });
        pendingMeter = undefined;
        shownFifths.clear();
    };
    const change = (node: TemporalNodeBase, change: Change) => {
        const item = itemOf(node);
        item.change = { ...item.change, ...change };
    };

    const flush = (track: Track) => {
        const event = events.get(track);
        if (!event) return;
        events.delete(track);
        const { pieces, heads } = event;
        let previous: TemporalNodeBase | undefined;
        for (let start = 0, end = 1; start < pieces.length; start = end++) {
            const { segment } = pieces[start];
            while (end < pieces.length && pieces[end].segment === segment) end++;
            const group = pieces.slice(start, end);
            const [{ node: first }] = group;
            // 恰好休止一整小节时写全休止符，不论这段时值能否写成单个音符
            if (!heads && segment.measure?.equals(group.reduce((sum, { node }) => sum.add(node.T), new Fraction()))) {
                for (const { node } of group) merged.set(node, first);
                itemOf(first).body = { kind: "rest", hidden: event.hidden };
                continue;
            }
            // 连音内外、相邻两个连音之间的书写时值不能相加
            for (const run of partition(group.map(piece => piece.value), i => tupletOf(group[i].node) === tupletOf(group[i - 1].node))) {
                const { node } = group[run.start];
                for (let k = run.start + 1; k < run.end; k++) merged.set(group[k].node, node);
                if (!heads) {
                    itemOf(node).body = { kind: "rest", duration: run.duration, hidden: event.hidden };
                    continue;
                }
                itemOf(node).body = {
                    kind: "chord",
                    heads: previous ? heads.map(({ accidental, ...head }) => head) : heads,
                    duration: run.duration,
                    scale: event.scale,
                    grace: event.grace,
                    down: false,
                };
                if (previous) push(ties, null, { from: previous, to: node, heads: heads.map((_, i) => i) });
                previous = event.last = node;
            }
        }
    };

    const startEvent = (node: TemporalNodeBase, staff: Staff, notes: NoteTemporalNode[], value: number, grace: boolean) => {
        const previous = events.get(node.track);
        flush(node.track);
        const pitched = notes.filter(note => note.name !== "0" && note.name !== "8");
        const event: SoundEvent = {
            scale: notes[0].ast.size / (4 * staff.space),
            grace,
            hidden: pitched.length === 0 && notes.every(note => note.name === "8"),
            pieces: [piece(node, value)],
        };
        events.set(node.track, event);
        if (!pitched.length) return;

        let known = memory.get(staff);
        if (!known) memory.set(staff, known = new Map());
        // 前端点属于上一个音（含并入它的增时线）、且两音前后相接的段才可能是延音线
        const from = adjacent(previous, node) ? previous!.last : undefined;
        const fromHeads = previous?.heads ?? [];
        // 升降号相对本谱表上写出的调号
        const signature = signatureOf(staff);
        const incoming = from ? (linksInto.get(node) ?? []).filter(link => previous!.pieces.some(piece => piece.node === ownerOf(link.from))) : [];
        const tiedFrom = (link: Link, head: Head) => head.alter === undefined || !covers(link.to, head) ? -1
            : fromHeads.findIndex(other => other.position === head.position && other.alter === head.alter && covers(link.from, other));
        const heads = pitched.map((note): Head => {
            const color = note.ast.color;
            const pitch = spell(note);
            if (!pitch) return { note, position: 0, color };
            const head: Head = { note, position: pitch.step - CLEFS[staff.clef].middle, alter: pitch.alter, color };
            // 延音线的后继既不写升降，也不改变记忆，除非要求写出
            if (!note.ast.force && incoming.some(link => tiedFrom(link, head) >= 0)) return head;
            const shown = known.get(head.position) ?? keyAlter(signature, pitch.step);
            return shown === pitch.alter && !note.ast.force ? head : { ...head, accidental: pitch.alter };
        });
        // 同一和弦的音互不影响，整列判定完再写入记忆
        for (const head of heads) if (head.accidental !== undefined) known.set(head.position, head.accidental);
        event.heads = heads.sort((a, b) => a.position - b.position);
        for (const link of incoming) {
            const tied = heads.map(head => tiedFrom(link, head)).filter(i => i >= 0);
            if (!tied.length) continue;
            push(ties, link.owner, { from: from!, to: node, heads: tied });
            link.tied = true;
        }
    };

    /** 调号与拍号先于同一列的音生效；行首之前与谱表之外的变更并入下一个行首记号 */
    const changes = (node: TemporalNodeBase) => {
        const staff = staffOf(node.track);
        for (const { ast } of isFold(node) ? node.members : [node]) {
            if (ast instanceof KeyNode) {
                fifths = keyOf(ast.tonality).fifths;
                if (!staff || !prefixes.has(line)) continue;
                const from = signatureOf(staff);
                if (from === fifths) continue;
                shownFifths.set(staff, fifths);
                memory.get(staff)?.clear();
                change(node, { key: { from, to: fifths } });
            } else if (ast instanceof MeterNode) {
                measure = ast.measureDuration;
                segment = { measure };
                const meter = measure && { numerator: ast.numerator, denominator: ast.denominator };
                if (!staff || !prefixes.has(line)) pendingMeter = meter;
                else if (meter) change(node, { meter });
            }
        }
    };

    /** value 取列上的节点：复合体的修饰在 lowering 时已提升到最外层；extra 是外层折叠体并入本和弦的音 */
    const visit = (node: TemporalNodeBase, value = writtenValue(node), grace = false, extra: NoteTemporalNode[] = []): void => {
        if (isGrace(node)) {
            if (node.ast.side === "post") visit(node.host, value, grace, extra);
            for (const member of node.graces) {
                changes(member);
                visit(member, undefined, true);
            }
            if (node.ast.side === "pre") visit(node.host, value, grace, extra);
            return;
        }
        const members = isFold(node) ? node.members : [node];
        const inner = innerOf(node);
        if (inner) return visit(inner, value, grace, [...extra, ...members.filter(isNote)]);
        const staff = staffOf(node.track);
        if (!staff) return;
        const notes = [...members.filter(isNote), ...extra];
        const kind = members.find(isLeaf)?.ast;
        if (notes.length) {
            lead();
            startEvent(node, staff, notes, value, grace);
        } else if (kind instanceof DashNode) {
            const event = events.get(node.track);
            if (adjacent(event, node)) {
                lead();
                event!.pieces.push(piece(node, value));
            }
        } else if (kind instanceof BarNode) {
            lead();
            itemOf(node).body = { kind: "bar", type: kind.type };
        } else if (kind instanceof RestNode) {
            lead();
            flush(node.track);
            itemOf(node).body = { kind: "multirest", count: kind.count, width: kind.width / staff.space };
        }
    };

    for (const column of lowering.columns) {
        const next = lineOf(column[0]);
        if (next !== line) [line, segment] = [next, { measure }];
        for (const node of column) changes(node);
        for (const node of column) visit(node);
        if (column.mergeKey !== MERGE_KEY_ANCHOR) continue;
        segment = { measure };
        for (const known of memory.values()) known.clear();
    }
    for (const track of [...events.keys()]) flush(track);

    // 简谱的连梁分组就是拍的分组；休止和长音打断五线谱连梁
    const beams = new Map<LayoutAttachment, TemporalNodeBase[][]>();
    for (const owner of relations("beam")) {
        const groups: TemporalNodeBase[][] = [];
        let group: TemporalNodeBase[] = [];
        const close = () => {
            if (group.length > 1) groups.push(group);
            else for (const node of group) chordAt(node)!.beam = undefined;
            group = [];
        };
        for (const endpoint of owner.endPoints!) {
            const node = drawn(endpoint);
            if (node === group.at(-1)) continue;
            const chord = chordAt(node);
            if (!chord || chord.duration.log > -1 || chord.beam) close();
            else {
                const previous = group.at(-1);
                if (previous && (staffOf(previous.track) !== staffOf(node.track) || lineOf(previous) !== lineOf(node))) close();
                chord.beam = group;
                group.push(node);
            }
        }
        close();
        if (groups.length) beams.set(owner, groups);
    }
    // 离中线最远的音在上方时符干朝下，连梁组整体判定；倚音符干总是朝上。符头自下而上排列
    const orient = (group: readonly Chord[]) => {
        const high = Math.max(...group.map(({ heads }) => heads.at(-1)!.position));
        const low = Math.min(...group.map(({ heads }) => heads[0].position));
        const down = !group[0].grace && high + low >= 0;
        for (const chord of group) chord.down = down;
    };
    for (const groups of beams.values()) for (const group of groups) orient(group.map(node => chordAt(node)!));
    for (const { body } of items.values()) if (body?.kind === "chord" && !body.beam) orient([body]);

    // 不是延音线的连续几段画成一条圆滑线
    const slurs = new Map<LayoutAttachment, Slur[]>();
    for (const [owner, list] of links) {
        let start = 0;
        for (let i = 0; i <= list.length; i++) {
            if (i < list.length && !list[i].tied) continue;
            if (i > start) {
                // 端点可以倒着写，画时按书写先后排序
                const [from, to] = [drawn(list[start].from), drawn(list[i - 1].to)].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
                if (from !== to && chordAt(from) && chordAt(to) && staffOf(from.track) === staffOf(to.track)) push(slurs, owner, { from, to });
            }
            start = i + 1;
        }
    }

    return { items, prefixes, beams, ties, slurs };
}
