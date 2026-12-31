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
    noteMembers,
    sizeOf,
    type FoldTemporal,
    type GraceTemporal,
    type LayoutAttachment,
    type LineOf,
    type LineView,
    type LoweringResult,
    type NoteTemporalNode,
    type TemporalNodeBase,
    type Track,
    type Extent,
} from "jpfun";
import { ENGRAVING } from "./bravura.js";
import { CLEFS, keyAlter, keyOf, spell, type Clef } from "./pitch.js";
import { partition, writtenValue, type Duration } from "./rhythm.js";

export interface Staff {
    readonly track: Track; // 谱表所在的行，即宿主声部
    readonly voices: readonly Track[]; // 画在这套五线上的声部，宿主声部在前
    readonly clef: Clef;
    readonly size: number; // 首个音符的字号，倚音等按它缩放
    readonly space: number; // 一个间距的像素数，见 SPACE
    readonly extent: Extent; // 外侧两条谱线（含线宽）相对中线的上下沿，像素
}

/** 间距与字号之比：五线谱高四个间距，略高于简谱的字身，符头与简谱数字相称 */
const SPACE = 0.3;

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

/**
 * 与同一谱表的其他声部同时发声时的角色：0 在上方，1 在下方；单独发声时缺省
 * 角色看同时发声的对方而不看声部序号，例如三个声部先后两两重叠时，中间的声部先在下方后在上方
 */
export type Voice = 0 | 1;

/** scale 是相对谱表的字号比例，倚音小于 1；分声部时上方符干朝上、下方朝下 */
export interface Chord {
    readonly kind: "chord";
    readonly heads: readonly Head[];
    readonly duration: Duration;
    readonly scale: number;
    readonly grace: boolean;
    down: boolean;
    beam?: readonly TemporalNodeBase[]; // 所在的五线谱连梁组
    voice?: Voice;
    // 同时起音的另一方声部的和弦：下方声部的升降号排在上方的左侧，相距不到三度时符头让到上方的右侧，上方的附点随之后移
    beside?: Chord;
}
/**
 * duration 缺省表示整小节休止；hidden 只占位不绘制
 * 分声部时上方的休止符上移、下方的下移，并让开 avoid 处另一方的符头
 */
export interface Rest { readonly kind: "rest"; readonly duration?: Duration; readonly hidden: boolean; voice?: Voice; avoid?: number }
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

/** 一次排版共享的谱表划分与五线谱语义 */
export interface StaffModel {
    staffOf(track: Track): Staff | undefined;
    /** 有刻印节点的谱表，按首次出现的顺序 */
    readonly staves: readonly Staff[];
    /** 这一行为声部画出的谱表；不是声部或本行不画谱表时为 undefined */
    staffOn(track: Track, line: number): Staff | undefined;
    /** 谱表在这一行画出：行首有谱号，且它的声部在这一行出现 */
    drawsOn(staff: Staff, view: LineView): boolean;
    readonly items: ReadonlyMap<TemporalNodeBase, Item>;
    /** 每行要刻印的节点，即 items 按行分组 */
    nodesOn(line: number): readonly TemporalNodeBase[];
    readonly prefixes: ReadonlyMap<number, Prefix>;
    /** 并入所在行行首记号的调号与拍号：写在谱表或包着谱表的轨上（如 @voices 之外），它们不再单独画出 */
    readonly absorbed: ReadonlySet<TemporalNodeBase>;
    /** 每条简谱连梁拆出的五线谱连梁组 */
    readonly beams: ReadonlyMap<LayoutAttachment, readonly (readonly TemporalNodeBase[])[]>;
    /** 键为所属连音线；null 是跨小节线或行拆分出的延音线 */
    readonly ties: ReadonlyMap<LayoutAttachment | null, readonly Tie[]>;
    readonly slurs: ReadonlyMap<LayoutAttachment, readonly Slur[]>;
    /** 有一段画不成五线谱的连音线，整条仍画简谱 */
    readonly partial: ReadonlySet<LayoutAttachment>;
}

type Arpeggio = TemporalNodeBase & { readonly ast: ArpeggioNode; readonly host: TemporalNodeBase };

export const isFold = (node?: TemporalNodeBase): node is FoldTemporal => node?.ast instanceof FoldNode;
export const isGrace = (node?: TemporalNodeBase): node is GraceTemporal => node?.ast instanceof GraceNode;
export const isArpeggio = (node?: TemporalNodeBase): node is Arpeggio => node?.ast instanceof ArpeggioNode;
const isNote = (node: TemporalNodeBase): node is NoteTemporalNode => node.ast instanceof NoteNode;

const LEAVES = [NoteNode, DashNode, BarNode, RestNode, KeyNode, MeterNode] as const;
/** 谱面元素：直接刻进所属主体的墨迹 */
export const isLeaf = (node: TemporalNodeBase) => LEAVES.some(type => node.ast instanceof type);

export const isWrapper = (node?: TemporalNodeBase): node is GraceTemporal | Arpeggio => isGrace(node) || isArpeggio(node);

/** 各行从内向外访问，含文字宿主上的倚音。倚音子域另行处理 */
export function visitWrappers(node: TemporalNodeBase, visit: (wrapper: GraceTemporal | Arpeggio) => void) {
    if (isFold(node)) {
        for (const row of node.rows) for (const item of row.items) visitWrappers(item, visit);
    } else if (isWrapper(node)) {
        visitWrappers(node.host, visit);
        visit(node);
    }
}

/** 五线谱接管的节点：谱面元素，以及含谱面元素的复合体 */
export const isStaffNode = (node: TemporalNodeBase): boolean =>
    isLeaf(node) || isWrapper(node) || isFold(node) && node.timeOrder.some(isStaffNode);

/** 和弦能画在它上面：沿倚音、琶音落到的宿主由五线谱接管（文字等宿主不行） */
const carriesNotes = (node: TemporalNodeBase): boolean => isWrapper(node) ? carriesNotes(node.host) : isStaffNode(node);

export const isBranch = (node: TemporalNodeBase) => (isWrapper(node) || isFold(node)) && carriesNotes(node);

/** 只有一个复合分支时沿用其主体，如 `1 ^ @grace(2, 3)`，多个分支则在共同的折叠体上画一个和弦 */
export function innerOf(node: TemporalNodeBase): TemporalNodeBase | undefined {
    if (isWrapper(node)) return node.host;
    if (!isFold(node)) return;
    const branches = node.members.filter(isBranch);
    if (branches.length === 1) return branches[0];
}

/** 同一个谱面事件的最外层节点，止于倚音子域和五线谱未接管的包装器 */
export function rootOf(node: TemporalNodeBase) {
    const stackable = node.foldedInto && carriesNotes(node);
    for (let parent = node.foldedInto; parent; parent = parent.foldedInto) {
        if (isFold(parent) && stackable || isWrapper(parent) && parent.host === node) node = parent;
        else break;
    }
    return node;
}

/** 连线端点与各分支都指向实际绘制和弦的节点 */
function ownerOf(node: TemporalNodeBase) {
    let owner = rootOf(node);
    for (let inner = innerOf(owner); inner; inner = innerOf(owner)) owner = inner;
    return owner;
}

/** 按借时前的书写起点判断相接，倚音在子域内用局部起点 */
function startOf(node: TemporalNodeBase) {
    const root = rootOf(node);
    return (isGrace(root.foldedInto) && root.foldedInto.starts.get(root)) || root.t;
}

/** 倚音块里的分声部：私有轨所在分组的成员，与宿主画在同一套五线里 */
export function graceVoices(track: Track): readonly Track[] | undefined {
    return track.parent?.groups.find(group => group.members.includes(track))?.members;
}

/**
 * 有音符或休止的列级轨是声部，与宿主同分部（Track.part）的分支归入宿主声部的谱表：@stack 的分支画进宿主的五线，@voices 的成员各成谱表
 * 宿主不是声部（如只有文字）时分支自成谱表，一套五线因此总在一行里
 * 谱号按全部声部的平均音高在高低音谱号间选择；没有声音的列级轨不画五线谱，子域私有轨（倚音）沿用父轨的谱表
 * 只依赖 lowering，接管哪些主体因此在排版前就能确定
 */
export function findStaves(lowering: LoweringResult, groups?: Map<TemporalNodeBase, TemporalNodeBase[]>): (track: Track) => Staff | undefined {
    const columnTracks = new Set<Track>();
    const sounds = new Map<Track, TemporalNodeBase[]>();
    for (const column of lowering.columns) {
        for (const node of column) {
            columnTracks.add(node.track);
            const members = groupMembers(node);
            if (members) groups?.set(node, members);
            for (const sound of members ?? [node]) {
                if (isNote(sound) || sound.ast instanceof RestNode) push(sounds, node.track, sound);
            }
        }
    }
    const headOf = (voice: Track): Track => voice.part !== voice && sounds.has(voice.parent!) ? headOf(voice.parent!) : voice;
    const entries = new Map<Track, { sum: number; count: number; size: number; voices: Track[] }>();
    for (const [voice, list] of sounds) {
        const head = headOf(voice);
        let entry = entries.get(head);
        if (!entry) entries.set(head, entry = { sum: 0, count: 0, size: sizeOf(list[0]), voices: [] });
        entry.voices.push(voice);
        for (const sound of list) {
            const pitch = isNote(sound) && spell(sound);
            if (pitch) {
                entry.sum += pitch.step;
                entry.count++;
            }
        }
    }
    const staves = new Map<Track, Staff>();
    for (const [track, { sum, count, size, voices }] of entries) {
        const bass = count > 0 && sum / count < CLEFS.treble.middle - 6;
        voices.sort((a, b) => Number(b === track) - Number(a === track));
        const space = size * SPACE;
        const half = (2 + ENGRAVING.staffLineThickness / 2) * space;
        const staff: Staff = { track, voices, clef: bass ? "bass" : "treble", size, space, extent: { top: -half, bottom: half } };
        for (const voice of voices) staves.set(voice, staff);
    }
    const staffOf = (track: Track): Staff | undefined =>
        staves.get(track) ?? (columnTracks.has(track) || !track.parent ? undefined : staffOf(track.parent));
    return staffOf;
}

/** 按谱表能接管的范围取主体，私有倚音在各自的子域内处理 */
function groupMembers(root: TemporalNodeBase) {
    if (!isFold(root) && !isWrapper(root)) return;
    return noteMembers(root).filter(member => isLeaf(member) && rootOf(member) === root);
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

/** 标签只连接端点包含的符头，增时线承接整个和弦 */
function coveredBy(end: TemporalNodeBase) {
    const notes = new Set<TemporalNodeBase>(noteMembers(end).filter(isNote));
    return (note: TemporalNodeBase) => !notes.size || notes.has(note);
}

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

/** 第 index 个声部中一个音或休止所占的时间 */
interface Span { readonly body: Chord | Rest; readonly index: number; readonly start: Fraction; readonly end: Fraction }

/**
 * 同一套五线上的几个声部同时发声时才分声部：与序号更小的声部同时发声的在下方，其余在上方
 * 休止符让开另一方的符头；上下两方同时起音的和弦互相记下，刻印时据此错开符头、附点与升降号
 */
function separateVoices(spans: Span[]) {
    spans.sort((a, b) => a.start.compare(b.start));
    const pairs: [upper: Span, lower: Span][] = [];
    const sounding: Span[] = [];
    for (const span of spans) {
        for (let i = sounding.length - 1; i >= 0; i--) if (sounding[i].end.compare(span.start) <= 0) sounding.splice(i, 1);
        for (const other of sounding) {
            if (other.index !== span.index) pairs.push(other.index < span.index ? [other, span] : [span, other]);
        }
        sounding.push(span);
    }
    for (const [upper, lower] of pairs) {
        upper.body.voice ??= 0;
        lower.body.voice = 1;
    }
    for (const [{ body: upper, start }, { body: lower, start: lowerStart }] of pairs) {
        if (upper.kind === "chord" && lower.kind === "chord") {
            if (upper.voice !== lower.voice && start.equals(lowerStart)) [upper.beside, lower.beside] = [lower, upper];
        } else if (upper.kind !== lower.kind) {
            const [rest, chord] = (upper.kind === "rest" ? [upper, lower] : [lower, upper]) as [Rest, Chord];
            const up = rest.voice === 0;
            const edge = up ? chord.heads.at(-1)!.position : chord.heads[0].position;
            rest.avoid = rest.avoid === undefined ? edge : up ? Math.max(rest.avoid, edge) : Math.min(rest.avoid, edge);
        }
    }
}

const EMPTY_LINE: readonly never[] = [];

/** 按绘制顺序收集每行的内容，跨行的关系留在经过的每一行 */
export function byLine<T>(items: Iterable<T>, start: (item: T) => number, end?: (item: T) => number) {
    const lines: T[][] = [];
    for (const item of items) {
        const first = start(item), last = end?.(item) ?? first;
        for (let line = first; line <= last; line++) (lines[line] ??= []).push(item);
    }
    return (line: number): readonly T[] => lines[line] ?? EMPTY_LINE;
}

/** 从固化后的时间列投影出五线谱语义：谱表划分只依赖 lowering，时值按本轮的行划分拆分，在排版开始前投影一次 */
export function buildModel(lowering: LoweringResult, lineOf: LineOf): StaffModel {
    // 谱号统计与符头刻印共用同一份复合体成员
    const groups = new Map<TemporalNodeBase, TemporalNodeBase[]>();
    const staffOf = findStaves(lowering, groups);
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
        const list: Link[] = [];
        for (let i = 1; i < ends.length; i++) {
            let from = ends[i - 1], to = ends[i];
            if ((from.t.compare(to.t) || from.order - to.order) > 0) [from, to] = [to, from];
            const link = { owner, from, to };
            list.push(link);
            push(linksInto, ownerOf(to), link);
        }
        links.set(owner, list);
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
    // 本列各声部（Track.voiceRoot，倚音随宿主）写出的：同时发声的声部互不影响，列末才并入 memory
    const written = new Map<Track, Map<number, number>>();
    const events = new Map<Track, SoundEvent>();
    // 书写的先后：倚音成员与宿主的 t 相同，端点排序看这里
    const order = new Map<TemporalNodeBase, number>();
    const piece = (node: TemporalNodeBase, value: number): Piece => {
        order.set(node, order.size);
        return { node, value, segment };
    };

    // 谱表的声部与包着谱表的轨（如 @voices 所在的轨）：写在这些轨上的调号与拍号作用于谱表，曲头等其余轨上的照原样画
    const governing = new Set<Track>();
    for (const column of lowering.columns) for (const { track } of column) {
        if (staffOf(track)) for (let at: Track | null = track; at && !governing.has(at); at = at.parent) governing.add(at);
    }
    // 本行行首之前、作用于谱表的调号与拍号，本行写出行首时并入其中
    const early: TemporalNodeBase[] = [];
    const absorbed = new Set<TemporalNodeBase>();
    const lead = () => {
        if (prefixes.has(line)) return;
        for (const [staff, known] of memory) if (signatureOf(staff) !== fifths) known.clear();
        prefixes.set(line, prefix = { fifths, meter: pendingMeter });
        pendingMeter = undefined;
        shownFifths.clear();
        for (const node of early) absorbed.add(node);
    };
    const change = (node: TemporalNodeBase, change: Change) => {
        const item = itemOf(node);
        item.change = { ...item.change, ...change };
    };

    // 一套五线上有几个声部时，按声部组记下各声部每个音与休止的时间范围，供判定同时发声：
    // 谱表的声部，或倚音块里同一分组的分声部（按块内的局部时间）
    const spans = new Map<readonly Track[], Span[]>();
    const flush = (track: Track) => {
        const event = events.get(track);
        if (!event) return;
        events.delete(track);
        const { pieces, heads } = event;
        const staff = staffOf(track)!;
        const voices = staff.voices.includes(track) ? staff.voices : graceVoices(track);
        // 只占位的隐藏休止不与其他声部错开
        const index = event.hidden || !voices ? -1 : voices.indexOf(track);
        const put = (group: readonly Piece[], body: Chord | Rest) => {
            const { node } = group[0];
            itemOf(node).body = body;
            if (index < 0 || voices!.length < 2) return;
            const last = group.at(-1)!.node;
            push(spans, voices!, { body, index, start: startOf(node), end: startOf(last).clone().add(last.T) });
        };
        let previous: TemporalNodeBase | undefined;
        for (let start = 0, end = 1; start < pieces.length; start = end++) {
            const { segment } = pieces[start];
            while (end < pieces.length && pieces[end].segment === segment) end++;
            const group = pieces.slice(start, end);
            const [{ node: first }] = group;
            // 恰好休止一整小节时写全休止符，不论这段时值能否写成单个音符
            if (!heads && segment.measure?.equals(group.reduce((sum, { node }) => sum.add(node.T), new Fraction()))) {
                for (const { node } of group) merged.set(node, first);
                put(group, { kind: "rest", hidden: event.hidden });
                continue;
            }
            // 连音内外、相邻两个连音之间的书写时值不能相加
            for (const run of partition(group.map(piece => piece.value), i => tupletOf(group[i].node) === tupletOf(group[i - 1].node))) {
                const { node } = group[run.start];
                for (let k = run.start + 1; k < run.end; k++) merged.set(group[k].node, node);
                if (!heads) {
                    put(group.slice(run.start, run.end), { kind: "rest", duration: run.duration, hidden: event.hidden });
                    continue;
                }
                put(group.slice(run.start, run.end), {
                    kind: "chord",
                    heads: previous ? heads.map(({ accidental, ...head }) => head) : heads,
                    duration: run.duration,
                    scale: event.scale,
                    grace: event.grace,
                    down: false,
                });
                if (previous) push(ties, null, { from: previous, to: node, heads: heads.map((_, i) => i) });
                previous = event.last = node;
            }
        }
    };

    const startEvent = (node: TemporalNodeBase, staff: Staff, notes: NoteTemporalNode[], value: number, grace: boolean) => {
        const previous = events.get(node.track);
        flush(node.track);
        const pitched = notes.filter(note => note.noteRole === "attack");
        const event: SoundEvent = {
            scale: sizeOf(notes[0]) / staff.size,
            grace,
            hidden: notes.every(note => note.name === "8"),
            pieces: [piece(node, value)],
        };
        events.set(node.track, event);
        if (!pitched.length) return;

        let known = memory.get(staff);
        if (!known) memory.set(staff, known = new Map());
        let mine = written.get(node.track.voiceRoot);
        if (!mine) written.set(node.track.voiceRoot, mine = new Map());
        // 前端点属于上一个音（含并入它的增时线）、且两音前后相接的段才可能是延音线
        const from = adjacent(previous, node) ? previous!.last : undefined;
        const fromHeads = previous?.heads ?? [];
        // 升降号相对本谱表上写出的调号
        const signature = signatureOf(staff);
        const incoming = from ? (linksInto.get(node) ?? [])
            .filter(link => {
                const start = ownerOf(link.from);
                return previous!.pieces.some(piece => piece.node === start);
            })
            .map(link => ({ link, starts: coveredBy(link.from), ends: coveredBy(link.to), tied: new Set<number>() })) : [];
        const heads = pitched.map((note): Head => {
            const color = note.ast.color;
            const pitch = spell(note);
            if (!pitch) return { note, position: 0, color };
            const head: Head = { note, position: pitch.step - CLEFS[staff.clef].middle, alter: pitch.alter, color };
            // 并列分支可以同音，每条线里的前后符头逐个配对
            let continued = false;
            for (const { starts, ends, tied } of incoming) {
                if (!ends(note)) continue;
                const i = fromHeads.findIndex((other, index) => other.position === head.position && other.alter === head.alter
                    && starts(other.note) && !tied.has(index));
                if (i < 0) continue;
                tied.add(i);
                continued = true;
            }
            // 延音线的后继既不写升降，也不改变记忆，除非要求写出
            if (continued && !note.ast.force) return head;
            const shown = mine.get(head.position) ?? known.get(head.position) ?? keyAlter(signature, pitch.step);
            return shown === pitch.alter && !note.ast.force ? head : { ...head, accidental: pitch.alter };
        });
        // 同一和弦的音互不影响，整个和弦判定完再写入
        for (const head of heads) if (head.accidental !== undefined) mine.set(head.position, head.accidental);
        event.heads = heads.sort((a, b) => a.position - b.position);
        for (const { link, tied } of incoming) {
            if (!tied.size) continue;
            push(ties, link.owner, { from: from!, to: node, heads: [...tied].sort((a, b) => a - b) });
            link.tied = true;
        }
    };

    /** 调号与拍号先于同一列的音生效；行首之前与谱表之外的变更并入下一个行首记号 */
    const changes = (node: TemporalNodeBase) => {
        const staff = staffOf(node.track);
        for (const member of isFold(node) ? node.timeOrder : [node]) {
            if (!member.visual) continue;
            const { ast } = member;
            if (!prefixes.has(line) && governing.has(node.track) && (ast instanceof KeyNode || ast instanceof MeterNode)) early.push(member);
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

    /** 各分支的主体合成一个谱面事件，时值修饰已在 lowering 时提升到最外层 */
    const visitBody = (root: TemporalNodeBase, grace: boolean, node = root, members = [root]) => {
        const staff = staffOf(root.track);
        if (!staff) return;
        const notes = members.filter(isNote);
        if (notes.length) {
            lead();
            return startEvent(node, staff, notes, writtenValue(root), grace);
        }
        const fold = isFold(node) ? node : undefined;
        const kind = fold && node.T.isZero()
            ? fold.timeOrder.find(member => member.ast instanceof BarNode)?.ast
            : (members[0] ?? fold?.rhythm ?? node).ast;
        if (kind instanceof DashNode) {
            const event = events.get(node.track);
            if (adjacent(event, node)) {
                lead();
                event!.pieces.push(piece(node, writtenValue(root)));
            }
        } else if (kind instanceof BarNode) {
            lead();
            // 同一谱表的几个声部共用一条小节线，反复记号取各声部的并，其余取更粗的线；倚音内的小节线各画各的
            const voice = staff.voices.includes(node.track);
            const shared = voice ? marks.get(staff) : undefined;
            if (shared?.body?.kind === "bar") {
                const types = [(shared.body as Bar).type, kind.type];
                const start = types.some(type => type === 3 || type === 5);
                const end = types.some(type => type === 4 || type === 5);
                shared.body = { kind: "bar", type: start && end ? 5 : start ? 3 : end ? 4 : Math.max(...types) };
                return;
            }
            const item = itemOf(node);
            item.body = { kind: "bar", type: kind.type };
            if (voice) marks.set(staff, item);
        } else if (kind instanceof RestNode) {
            lead();
            flush(node.track);
            // 几个声部同时的多小节休止只写先出现的一个
            if (marks.get(staff)?.body?.kind === "multirest") return;
            const item = itemOf(node);
            item.body = { kind: "multirest", count: kind.count, width: kind.width / staff.space };
            marks.set(staff, item);
        }
    };

    /** 各分支的倚音从主体向两侧依次排开，临时记号按从左到右的顺序生效 */
    const visit = (root: TemporalNodeBase, grace = false): void => {
        if (grace) changes(root);
        const members = grace ? groupMembers(root) : groups.get(root);
        if (!members) return visitBody(root, grace);
        const pre: GraceTemporal[] = [], post: GraceTemporal[] = [];
        visitWrappers(root, node => {
            if (isGrace(node)) (node.ast.side === "pre" ? pre : post).push(node);
        });
        for (const group of pre.reverse()) for (const member of group.graces) visit(member, true);
        visitBody(root, grace, ownerOf(root), members);
        for (const group of post) for (const member of group.graces) visit(member, true);
    };

    // 本列各谱表已写出的小节线与整小节休止，同一谱表的几个声部共用一个
    const marks = new Map<Staff, Item>();
    for (const column of lowering.columns) {
        const next = lineOf(column[0]);
        if (next !== line) {
            [line, segment] = [next, { measure }];
            early.length = 0;
        }
        for (const node of column) changes(node);
        marks.clear();
        for (const node of column) visit(node);
        for (const [voice, accidentals] of written) {
            const known = memory.get(staffOf(voice)!)!;
            for (const [position, alter] of accidentals) known.set(position, alter);
        }
        written.clear();
        if (column.mergeKey !== MERGE_KEY_ANCHOR) continue;
        segment = { measure };
        for (const known of memory.values()) known.clear();
    }
    for (const track of events.keys()) flush(track);
    for (const list of spans.values()) separateVoices(list);

    // 简谱的连梁分组就是拍的分组；休止、长音与分声部时上下方的改变打断五线谱连梁
    const beams = new Map<LayoutAttachment, TemporalNodeBase[][]>();
    for (const owner of relations("beam")) {
        const groups: TemporalNodeBase[][] = [];
        let group: TemporalNodeBase[] = [];
        // 组内首个分声部的音在上方还是下方
        let role: number | undefined;
        const close = () => {
            if (group.length > 1) groups.push(group);
            else for (const node of group) chordAt(node)!.beam = undefined;
            group = [];
            role = undefined;
        };
        for (const endpoint of owner.endPoints!) {
            const node = drawn(endpoint);
            if (node === group.at(-1)) continue;
            const chord = chordAt(node);
            if (!chord || chord.duration.log > -1 || chord.beam) close();
            else {
                const previous = group.at(-1);
                if (previous && (staffOf(previous.track) !== staffOf(node.track) || lineOf(previous) !== lineOf(node)
                    || role !== undefined && chord.voice !== undefined && role !== chord.voice)) close();
                chord.beam = group;
                group.push(node);
                role ??= chord.voice;
            }
        }
        close();
        if (groups.length) beams.set(owner, groups);
    }
    // 离中线最远的音在上方时符干朝下，连梁组整体判定；倚音符干总是朝上，分声部时上方朝上、下方朝下。符头自下而上排列
    const orient = (group: readonly Chord[]) => {
        const voice = group.find(chord => chord.voice !== undefined)?.voice;
        let high = -Infinity, low = Infinity;
        for (const { heads } of group) {
            high = Math.max(high, heads.at(-1)!.position);
            low = Math.min(low, heads[0].position);
        }
        const down = voice !== undefined ? voice === 1 : !group[0].grace && high + low >= 0;
        for (const chord of group) chord.down = down;
    };
    for (const groups of beams.values()) for (const group of groups) orient(group.map(node => chordAt(node)!));
    for (const { body } of items.values()) if (body?.kind === "chord" && !body.beam) orient([body]);

    // 不是延音线的连续几段画成一条圆滑线；每段两端都是同一谱表上的音才画得成，有一段画不成（连到休止、文字或别的谱表）的整条仍画简谱，
    // 画不成的段也断开圆滑线，其余各段照样记下
    const slurs = new Map<LayoutAttachment, Slur[]>();
    const partial = new Set<LayoutAttachment>();
    for (const [owner, list] of links) {
        // 按原端点序列合并连续的圆滑线，遇到延音线、画不出的段或末尾时收束。
        const ends = owner.endPoints!;
        let start = 0;
        for (let i = 0; i <= list.length; i++) {
            const link = list[i];
            if (link && !link.tied) {
                const from = drawn(link.from), to = drawn(link.to);
                if (chordAt(from) && chordAt(to) && staffOf(from.track) === staffOf(to.track)) continue;
                partial.add(owner);
            }
            if (start < i) {
                const [from, to] = [drawn(ends[start]), drawn(ends[i])].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
                if (from !== to) push(slurs, owner, { from, to });
            }
            start = i + 1;
        }
    }

    return {
        staffOf,
        staves: [...new Set([...items.keys()].map(node => staffOf(node.track)!))],
        // 有谱面元素的行在行首写谱号，每个声部都画出所在的谱表
        staffOn(track, line) {
            const staff = staffOf(track);
            return staff?.voices.includes(track) && prefixes.has(line) ? staff : undefined;
        },
        drawsOn: (staff, view) => prefixes.has(view.index) && staff.voices.some(voice => view.trackRuns.has(voice)),
        items, nodesOn: byLine(items.keys(), lineOf), prefixes, absorbed, beams, ties, slurs, partial,
    };
}
