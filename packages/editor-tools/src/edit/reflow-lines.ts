/**
 * 自动断行与声部语法糖重排引擎
 *
 * 1. 基于 AST 为可改写的关系补齐和去重标签，保留跨重排范围的端点名称；
 * 2. 将 `@voices` / `@voice` 与 `V:` / `N:` / `L:` 统一拉平为多轨时间流，跨行自动补齐歌词 `@`；
 * 3. 单次自然横排测宽（按对象时间 `obj.t` 直接归入切点段）+ 动态规划选出最优断点；
 * 4. 输出规范 `V:` / `N:` / `L:` 或保留显式声部调用，关系调用挂在最晚端点所在系统末尾
 */
import {
    MERGE_KEY_ANCHOR,
    ASTBraceNode,
    ASTFunctionNode,
    ASTLabelNode,
    type ASTNodeBase,
    ASTTextNode,
    BarNode,
    BeamNode,
    ErrorDiagnostic,
    Fraction,
    LYRIC_OPENING_PUNCTUATION,
    LYRIC_SILENT_PUNCTUATION,
    TieNode,
    VoiceNode,
    VoiceNameTemporal,
    VoicesNode,
    callArgName,
    chooseLineBreaks,
    compileScore,
    findClosingQuote,
    markdownToggles,
    DEFAULT_PAGE_CONFIG,
    isLayoutAttachment,
    isQuotedString,
    preprocessSource,
    quoteSourceString,
    readCall,
    resolveArgDef,
    resolveConnections,
    type CompileScoreOptions,
    type CompileScoreResult,
    type ConnectionSpec,
    type LyricSlot,
    type SourceEdit,
    type SourceSpan,
    type TemporalNodeBase,
    type Track,
    type VoiceConnection,
} from "jpfun";
import { boundaryIndex, groupFor } from "./collections.js";
import { callNameOf, climbSingleWrappers, endpointsOf } from "./index-targets.js";
import { allocateLabels, applySourceEditsToText, SYMBOL_TOKEN_END_RE } from "./spans.js";

/** 其余字段是测量自然宽度的编译选项，应与预览一致，例如文本测量器与记谱法 */
export interface ReflowLineBreaksOptions extends Omit<CompileScoreOptions, "horizontalOnly"> {
    readonly barsPerLine?: number;
    readonly ranges?: readonly SourceSpan[];
    /** 重排后仍使用原有的显式声部与换行调用 */
    readonly preserveCalls?: boolean;
}

const BARRIER_CALLS = new Set(["page", "head", "set"]);

interface Patch { start: number; end: number; order: number; text: string }
interface RawPiece {
    span: SourceSpan;
    labels: ASTLabelNode[];
    barType: number;
    t: Fraction;
    end: Fraction;
}
interface VoiceSys {
    name: string;
    braced?: boolean;
    pieces: RawPiece[];
    lyricTimes: Fraction[];
    lyrics: VoiceNode["lyrics"];
    end: Fraction;
    blocked: boolean;
}
interface SystemInfo {
    span: SourceSpan;
    sugar: boolean;
    callParts?: string[];
    explicitBreak?: boolean;
    explicitConn: boolean;
    specs: readonly ConnectionSpec[];
    conns: readonly VoiceConnection[];
    braceSpace: number;
    fontSize: number;
    voices: VoiceSys[];
    rels: ASTFunctionNode[];
    finalBar: boolean;
    ok: boolean;
}
type MergedPiece = Pick<RawPiece, "barType" | "t" | "end"> & { text: string };
type MergedBlock = ReturnType<typeof buildBlock>;

function hasComment(comments: readonly SourceSpan[], a: number, b: number): boolean {
    const next = comments[boundaryIndex(comments, span => span.end <= a)];
    return a < b && !!next && next.start < b;
}

function createTemporalLookup(astToTemporal: ReadonlyMap<ASTNodeBase, TemporalNodeBase[]>) {
    const cache = new WeakMap<ASTNodeBase, TemporalNodeBase[]>();
    const get = (n: ASTNodeBase): TemporalNodeBase[] => {
        let r = cache.get(n);
        if (!r) {
            r = [...(astToTemporal.get(n) ?? [])];
            for (const c of n.children ?? []) r.push(...get(c));
            cache.set(n, r);
        }
        return r;
    };
    return get;
}

/** 展开节点可能指向定义处。沿父链回到这次调用在谱面中的源码位置。 */
function sourceSite(node: ASTNodeBase) {
    let span = node.sourceSpan;
    for (let p = node.parent; p; p = p.parent) {
        if (span.start < p.sourceSpan.start || span.end > p.sourceSpan.end) span = p.sourceSpan;
    }
    return span;
}

function inRange(node: ASTNodeBase, start: number, end: number) {
    const pos = sourceSite(node).start;
    return start <= pos && pos < end;
}

function collapseNewlines(text: string): string {
    if (!/[\r\n]/.test(text)) return text;
    let out = "";
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"') {
            const c = findClosingQuote(text, i, text.length);
            if (c >= 0) { out += text.slice(i, c + 1); i = c; continue; }
        }
        if (ch === "\r" || ch === "\n") {
            out = out.replace(/[ \t]+$/, "");
            while (i + 1 < text.length && /[\r\n \t]/.test(text[i + 1])) i++;
            if (out) out += " ";
        } else out += ch;
    }
    return out.trim();
}

function slicePatched(src: string, a: number, b: number, patches: readonly Patch[]): string {
    let out = "", pos = a;
    for (const p of patches) {
        if (p.start < a || p.end > b || p.start < pos) continue;
        if (p.start === p.end && (p.order === 0 ? p.start === b : p.start === a)) continue;
        out += src.slice(pos, p.start) + p.text;
        pos = p.end;
    }
    return pos === a ? src.slice(a, b) : out + src.slice(pos, b);
}

function trimEdit(src: string, a: number, b: number, next: string): SourceEdit | null {
    const orig = src.slice(a, b);
    if (orig === next) return null;
    let p = 0, mp = Math.min(orig.length, next.length);
    while (p < mp && orig.charCodeAt(p) === next.charCodeAt(p)) p++;
    if (p > 0 && orig.charCodeAt(p - 1) >= 0xd800 && orig.charCodeAt(p - 1) <= 0xdbff) p--;
    let s = 0, ms = Math.min(orig.length - p, next.length - p);
    while (s < ms && orig.charCodeAt(orig.length - 1 - s) === next.charCodeAt(next.length - 1 - s)) s++;
    if (s > 0 && orig.charCodeAt(orig.length - s) >= 0xdc00 && orig.charCodeAt(orig.length - s) <= 0xdfff) s--;
    return { span: { start: a + p, end: b - s }, text: next.slice(p, next.length - s) };
}

/** 将 `LyricSlot[]` 切片还原为自然 `L:` 歌词（单汉字紧凑连写、ASCII 空格分词、自动闭合跨行 Markdown） */
function formatLyricSlice(allSlots: readonly LyricSlot[], from: number, to?: number, quote = false): string | null {
    const slice = allSlots.slice(from, to);
    // 空槽可省略，词尾延长的 null 需要保留
    while (slice.at(-1)?.length === 0) slice.pop();
    if (!slice.some(runs => runs?.length)) return null;

    let out = "", mask = 0, prevCjk = false;
    for (let i = 0; i < slice.length;) {
        const runs = slice[i];
        if (!runs?.length) {
            const close = mask & ~(slice.slice(i + 1).find(r => r?.length)?.[0].mask ?? 0);
            if (close) { out += markdownToggles(close); mask ^= close; }
            out += out ? " @" : "@";
            prevCjk = false;
            i++;
            continue;
        }
        let span = 0;
        while (slice[i + 1 + span] === null) span++;

        const plain = runs.map(r => r.text).join(""), chars = [...plain];
        let a = 0, b = chars.length;
        while (a < b && LYRIC_OPENING_PUNCTUATION.includes(chars[a])) a++;
        while (b > a && LYRIC_SILENT_PUNCTUATION.includes(chars[b - 1]) && !LYRIC_OPENING_PUNCTUATION.includes(chars[b - 1])) b--;
        const core = chars.slice(a, b);
        const isCjk = span === 0 && core.length === 1 && core[0].codePointAt(0)! > 0x7f;
        const hyphen = span === 0 && b === chars.length && plain.length >= 2 && plain.endsWith("-") && !plain.slice(0, -1).includes("-");
        const isAscii = span === 0 && core.length >= 1 && /^[\x21-\x7e]+$/.test(plain) && (hyphen || !plain.includes("-"))
            && !core.some(ch => LYRIC_OPENING_PUNCTUATION.includes(ch));

        if (out && !(prevCjk && isCjk)) {
            const close = mask & ~runs[0].mask;
            if (close) { out += markdownToggles(close); mask ^= close; }
            out += " ";
        }
        let tok = "";
        runs.forEach((run, ri) => {
            if (mask !== run.mask) { tok += markdownToggles(mask ^ run.mask); mask = run.mask; }
            const keepH = isAscii && hyphen && ri === runs.length - 1 && run.text.endsWith("-");
            tok += (keepH ? run.text.slice(0, -1) : run.text).replace(/[\\{}@\-*_^]/g, "\\$&") + (keepH ? "-" : "");
        });
        out += !isCjk && !isAscii ? `{${tok}${"@".repeat(span)}}` : tok;
        prevCjk = isCjk;
        i += 1 + span;
    }
    if (mask) out += markdownToggles(mask);
    return quote || /[\r\n%"]/.test(out) || out.endsWith("\\") || out.trim() !== out ? quoteSourceString(out) : out;
}

function buildRelationPlan(src: string, labels: ReadonlyMap<ASTFunctionNode, ASTLabelNode>, rename: ReadonlySet<ASTFunctionNode>) {
    const epLabels = new Map<ASTFunctionNode, string>(), patches: Patch[] = [];
    const fresh = rename.size ? allocateLabels(src, "t", rename.size) : [];
    for (const ep of rename) {
        const name = fresh[epLabels.size], label = labels.get(ep);
        epLabels.set(ep, name);
        if (label) {
            patches.push({ ...label.sourceSpan, order: 1, text: `@${name}` });
            continue;
        }
        const wrap = climbSingleWrappers(ep);
        const needBrace = (ep.callName === "up" || ep.callName === "down") && src[ep.sourceSpan.end - 1] !== ")"
            && !(wrap instanceof ASTBraceNode && src[wrap.sourceSpan.start] === "{")
            && !(ep.parent instanceof ASTBraceNode && ep.parent.children.length === 1 && src[ep.parent.sourceSpan.start] === "{");
        const end = wrap.sourceSpan.end;
        const hasBareAt = src[end] === "@" && (end + 1 >= src.length || /[\s(){},]/.test(src[end + 1]));
        const nxt = src[hasBareAt ? end + 1 : end] ?? "";
        const sp = nxt && !/[\s){},]/.test(nxt) ? " " : "";
        if (needBrace) {
            patches.push({ start: wrap.sourceSpan.start, end: wrap.sourceSpan.start, order: 0, text: "{" });
            patches.push({ start: end, end: end, order: 2, text: `}@${name}${sp}` });
        } else patches.push({ start: end, end: end, order: 1, text: `@${name}${sp}` });
        if (hasBareAt) patches.push({ start: end, end: end + 1, order: 3, text: "" });
    }
    patches.sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
    return { epLabels, patches };
}

/** 省略的端点由解析器从前文补在显式标签之前。 */
function implicitEnds(masked: string, rel: ASTFunctionNode, call = readCall(masked, rel.sourceSpan.start, rel.sourceSpan.end)) {
    if (!(rel instanceof TieNode || rel instanceof BeamNode)) return [];
    const written = call?.args.filter(a => a.valueSpan.start < a.valueSpan.end && !callArgName(masked, a)).length ?? 0;
    return rel.endPoints.slice(0, rel.endPoints.length - written);
}

function formatRelation(src: string, masked: string, rel: ASTFunctionNode, epLabels: ReadonlyMap<ASTFunctionNode, string>): string {
    const eps = endpointsOf(rel), call = readCall(masked, rel.sourceSpan.start, rel.sourceSpan.end);
    const raw = () => src.slice(rel.sourceSpan.start, rel.sourceSpan.end).trim();
    if (!call?.closeParenSpan || eps.length < 2) return raw();
    if (!eps.some(ep => epLabels.has(ep)) && !implicitEnds(masked, rel, call).length) return raw();
    const names = eps.map(ep => epLabels.get(ep) ?? ep.label);
    if (names.some(n => !n)) return raw();
    if (rel instanceof TieNode || rel instanceof BeamNode) {
        const named = call.args.filter(a => Boolean(callArgName(masked, a)))
            .map(a => src.slice(a.span.start, a.span.end).trim());
        return `@${rel.callName}(${[...names, ...named].join(", ")})`;
    }
    const labelDefs = rel.def!.args.filter(arg => arg.type === "label");
    const winners = new Map<number, SourceSpan | undefined>();
    call.args.forEach((a, i) => {
        const name = callArgName(masked, a);
        const empty = a.valueSpan.start >= a.valueSpan.end;
        if (empty && !name) return;
        const def = resolveArgDef(rel.def!, name, i);
        const idx = def ? labelDefs.indexOf(def) : -1;
        if (idx >= 0 && idx < names.length) winners.set(idx, empty ? undefined : a.valueSpan);
    });
    const argPatches: Patch[] = [...winners].flatMap(([idx, span]) =>
        span ? [{ start: span.start, end: span.end, order: 0, text: names[idx]! }] : [],
    );
    return slicePatched(src, rel.sourceSpan.start, rel.sourceSpan.end, argPatches).trim();
}

/** 显式传参（自定义行距）或紧跟上一次换行（空行）的 br 不能被重排改写 */
const isFixedBreak = (masked: string, node: ASTNodeBase, repeated: boolean) => repeated
    || masked[node.sourceSpan.start] === "@" && Boolean(readCall(masked, node.sourceSpan.start, node.sourceSpan.end)?.args.length);

function extractStream(
    src: string,
    masked: string,
    items: readonly ASTNodeBase[],
    temporalsOf: (n: ASTNodeBase) => TemporalNodeBase[],
    startT: Fraction,
) {
    const pieces: RawPiece[] = [], rels: ASTFunctionNode[] = [];
    let cur = startT, blocked = false, lastBr = -1;

    for (const item of items) {
        const name = callNameOf(item);
        if (name === "br") { if (isFixedBreak(masked, item, lastBr === pieces.length)) blocked = true; lastBr = pieces.length; continue; }
        if (name === "page") { blocked = true; continue; }
        if (item instanceof ASTFunctionNode && endpointsOf(item).length) { rels.push(item); continue; }
        if (item instanceof ASTLabelNode) { pieces.at(-1)?.labels.push(item); continue; }

        if (item instanceof ASTTextNode && !src.slice(item.sourceSpan.start, item.sourceSpan.end).trim()) continue;
        if (name === "set") blocked = true;
        let t0 = cur.clone(), t1 = cur.clone();
        for (const [k, t] of temporalsOf(item).entries()) {
            const e = t.T.isZero() ? t.t : t.t.clone().add(t.T);
            if (k === 0 || t.t.compare(t0) < 0) t0 = t.t.clone();
            if (k === 0 || e.compare(t1) > 0) t1 = e;
        }
        if (t1.compare(cur) > 0) cur = t1;
        pieces.push({
            span: item.sourceSpan, labels: [],
            barType: item instanceof BarNode ? item.type : -1,
            t: t0, end: t1,
        });
    }
    return { pieces, rels, end: cur, blocked, hasBreak: lastBr >= 0 };
}

/** 仅给正文和歌词值留空，分行时沿用外层调用、别名、参数名和间距等原文 */
function voiceCallParts(src: string, masked: string, span: SourceSpan, voices: readonly VoiceNode[]) {
    const parts: string[] = [];
    let cursor = span.start;
    for (const voice of voices) {
        const { start, end } = voice.sourceSpan;
        const call = masked[start] === "@" && readCall(masked, start, end);
        if (!call || call.span.end !== end) return;
        const fields = call.args.filter((arg, i) => i === 0 || !resolveArgDef(VoiceNode.def, callArgName(masked, arg), i));
        if (fields.length !== voice.lyrics.length + 1) return;
        for (const [i, arg] of fields.entries()) {
            const { start, end } = arg.valueSpan;
            // 表达式歌词无法按原文拆分
            if (i && !isQuotedString(masked, start, end) && /^(?:"|@[a-z_])/i.test(masked.slice(start, end))) return;
            parts.push(src.slice(cursor, start));
            cursor = end;
        }
    }
    parts.push(src.slice(cursor, span.end));
    return parts;
}

function extractSystems(
    src: string, compiled: CompileScoreResult, comments: readonly SourceSpan[],
    temporalsOf: (n: ASTNodeBase) => TemporalNodeBase[], preserveCalls: boolean,
) {
    const { maskedSource: masked } = compiled, top = compiled.ast.content;
    // 宏展开的音符可能共用定义处的源码位置，按本次展开的事件身份归属歌词槽。
    const lyricNodes = new Set(compiled.layout.hosts.filter(h => h.ports["lyric"]).map(h => h.node));
    const lyricTimesIn = (events: TemporalNodeBase[], track: Track | undefined) => events
        .filter(node => node.track === track && lyricNodes.has(node))
        .map(node => node.t).sort((a, b) => a.compare(b));
    const systems: SystemInfo[] = [], gapsOk: boolean[] = [];
    let barrier = false, lastBr = -1;

    const push = (sys: SystemInfo) => {
        // 行末空白属于系统之间的分隔，尤其是空行简写的第一个换行符。
        while (sys.span.end > sys.span.start && /\s/.test(masked[sys.span.end - 1])) sys.span.end--;
        const prev = systems.at(-1);
        if (prev) gapsOk.push(!barrier && !prev.finalBar && !hasComment(comments, prev.span.end, sys.span.start));
        systems.push(sys);
        barrier = false;
    };

    for (let i = 0; i < top.length;) {
        const node = top[i], name = callNameOf(node);
        if (node instanceof ASTTextNode && !src.slice(node.sourceSpan.start, node.sourceSpan.end).trim()) { i++; continue; }
        if (name === "br") { if (isFixedBreak(masked, node, lastBr === systems.length)) barrier = true; lastBr = systems.length; i++; continue; }
        if (BARRIER_CALLS.has(name)) { barrier = true; i++; continue; }

        if (node instanceof VoiceNode || node instanceof VoicesNode) {
            const multi = node instanceof VoicesNode, vNodes = multi ? node.voices : [node];
            const preserve = preserveCalls && masked[node.sourceSpan.start] === "@";
            const callParts = preserve ? voiceCallParts(src, masked, node.sourceSpan, vNodes) : undefined;
            const specs = multi ? node.connectionSpecs : [], conns = multi ? resolveConnections(specs, vNodes.length, node.sourceSpan) : [];
            let explicitConn = false, customGap = false;
            if (multi && !preserve) {
                if (masked[node.sourceSpan.start] === "@") {
                    for (const a of readCall(masked, node.sourceSpan.start, node.sourceSpan.end)?.args ?? []) {
                        const k = callArgName(masked, a)?.toLowerCase();
                        if (k === "connect") explicitConn = true; else if (k === "gap" || k === "mingap") customGap = true;
                    }
                } else {
                    explicitConn = node.sourceSpan.start < vNodes[0].sourceSpan.start
                        || vNodes.some((v, k) => k > 0 && Boolean(masked.slice(vNodes[k - 1].sourceSpan.end, v.sourceSpan.start).trim()));
                }
            }
            // N:/L: 写不出显式歌词间距，带这些参数的 @voice 不参与重排
            if (!preserve) for (const v of vNodes) {
                if (masked[v.sourceSpan.start] !== "@") continue;
                for (const a of readCall(masked, v.sourceSpan.start, v.sourceSpan.end)?.args ?? []) {
                    const k = callArgName(masked, a)?.toLowerCase();
                    if (k === "lyricgap" || k === "lyricrowgap") customGap = true;
                }
            }
            const rels: ASTFunctionNode[] = [];
            let explicitBreak = false;
            const voices: VoiceSys[] = vNodes.map(v => {
                const nameHost = temporalsOf(v)[0], raw = v.content as ASTNodeBase;
                const { start, end } = raw.sourceSpan;
                // 展开调用也会生成 ASTBraceNode，重排只能搬动调用本身。
                const expanded = masked[start] === "@" && readCall(masked, start, end)?.span.end === end;
                const braced = raw instanceof ASTBraceNode && !expanded;
                const items = braced ? raw.content : [raw];
                const s = extractStream(src, masked, items, temporalsOf, nameHost?.t ?? new Fraction());
                explicitBreak ||= s.hasBreak;
                rels.push(...s.rels);
                return {
                    name: v.name, braced, pieces: s.pieces, end: s.end, blocked: s.blocked,
                    lyricTimes: lyricTimesIn(temporalsOf(raw), nameHost?.track),
                    lyrics: v.lyrics,
                };
            });
            let endOff = node.sourceSpan.end, idx = i + 1;
            while (idx < top.length) {
                const c = top[idx];
                if (c instanceof ASTTextNode && !src.slice(c.sourceSpan.start, c.sourceSpan.end).trim()) { idx++; continue; }
                if (!(c instanceof ASTFunctionNode) || !endpointsOf(c).length) break;
                if (hasComment(comments, endOff, c.sourceSpan.start) || /\r?\n[ \t]*\r?\n/.test(masked.slice(endOff, c.sourceSpan.start))) break;
                rels.push(c);
                endOff = c.sourceSpan.end;
                idx++;
            }
            const connOk = conns.every((c, i) => c.from > (conns[i - 1]?.to ?? 0) && c.from <= c.to);
            push({
                span: { start: node.sourceSpan.start, end: endOff }, sugar: true, callParts, explicitBreak, explicitConn, specs, conns,
                braceSpace: multi && vNodes.length > 1 ? node.braceSpace : 0, fontSize: node.size, voices, rels,
                finalBar: voices.every(v => v.pieces.at(-1)?.barType === 2),
                ok: (preserve ? !!callParts : !customGap && connOk) && !hasComment(comments, node.sourceSpan.start, endOff)
                    && voices.every(v => v.pieces.length > 0 && !v.blocked),
            });
            i = idx;
            continue;
        }

        const bare: ASTNodeBase[] = [];
        const b0 = node.sourceSpan.start;
        let b1 = node.sourceSpan.end, j = i;
        while (j < top.length) {
            const cur = top[j], cn = callNameOf(cur);
            if (cn === "br" || BARRIER_CALLS.has(cn) || cur instanceof VoiceNode || cur instanceof VoicesNode) break;
            if (bare.length && hasComment(comments, b1, cur.sourceSpan.start)) break;
            bare.push(cur); b1 = cur.sourceSpan.end; j++;
        }
        const events = bare.flatMap(temporalsOf);
        const s = extractStream(src, masked, bare, temporalsOf, events[0]?.t ?? new Fraction());
        const hasBar = s.pieces.some(p => p.barType >= 0), lastP = s.pieces.at(-1);
        if (!hasBar) barrier = true;
        push({
            span: { start: b0, end: b1 }, sugar: false, explicitConn: false, specs: [], conns: [], braceSpace: 0, fontSize: 18,
            voices: [{
                name: "", pieces: s.pieces, end: s.end, blocked: s.blocked, lyrics: [],
                lyricTimes: lyricTimesIn(events, compiled.lowering.rootTrack),
            }],
            rels: s.rels, finalBar: lastP?.barType === 2,
            ok: hasBar && !hasComment(comments, b0, b1) && !s.blocked,
        });
        if ((lastP?.barType ?? -1) < 0) barrier = true;
        i = j;
    }
    return { systems, gapsOk };
}

function groupSystems(systems: readonly SystemInfo[], gapsOk: readonly boolean[], ranges?: readonly SourceSpan[]) {
    const selected = (sys: SystemInfo) => sys.ok && (!ranges?.length || ranges.some(r => r.start < sys.span.end && r.end > sys.span.start));
    const groups: SystemInfo[][] = [];
    for (let i = 0; i < systems.length;) {
        const first = systems[i];
        if (!selected(first)) { i++; continue; }
        let hasSugar = first.sugar;
        const gNames = first.conns.map(c => c.name ?? ""), vNames = first.voices.map(v => v.name);
        const lNames = first.voices.map(v => v.lyrics.map(l => l.name));
        let end = i + 1;
        while (end < systems.length && gapsOk[end - 1]) {
            const prev = systems[end - 1], next = systems[end], vc = prev.voices.length;
            if (!selected(next) || vc !== next.voices.length) break;
            // 显式调用只合并正文与歌词值以外完全一致的系统
            if (prev.callParts?.length !== next.callParts?.length || prev.callParts?.some((part, i) => part !== next.callParts![i])) break;
            if (prev.voices.some(v => !v.end.equals(prev.voices[0].end))) break;
            if (prev.voices.some(v => v.lyrics.some(l => l.tokens.slice(v.lyricTimes.length).some(t => Boolean(t?.length))))) break;
            if (vc > 1 && (prev.conns.length !== next.conns.length || prev.conns.some((a, c) => {
                const b = next.conns[c];
                return a.kind !== b.kind || a.from !== b.from || a.to !== b.to || Boolean(b.name && b.name !== gNames[c]);
            }))) break;
            if (next.voices.some((nv, v) => (hasSugar && nv.name && nv.name !== vNames[v])
                || nv.lyrics.some((nl, r) => lNames[v][r] !== undefined && nl.name && nl.name !== lNames[v][r]))) break;
            if (!hasSugar && next.sugar) { hasSugar = true; next.voices.forEach((nv, v) => { vNames[v] = nv.name; }); }
            next.voices.forEach((nv, v) => nv.lyrics.forEach((nl, r) => { lNames[v][r] ??= nl.name; }));
            end++;
        }
        groups.push(systems.slice(i, end));
        i = end;
    }
    return groups;
}

function buildBlock(
    src: string,
    masked: string,
    systems: readonly SystemInfo[],
    plan: ReturnType<typeof buildRelationPlan>,
    temporalsOf: (n: ASTNodeBase) => TemporalNodeBase[],
    isBlocked: (at: Fraction) => boolean,
    preserveCalls: boolean,
) {
    const first = systems[0], vc = first.voices.length, sugar = systems.some(s => s.sugar);
    const baseSpecs = (systems.find(s => s.specs.length > 0) ?? first).specs;
    const mergedSpecs = baseSpecs.map((sp, k) => {
        const name = sp.name ?? systems.map(s => s.specs[k]?.name).find(Boolean);
        return { ...sp, ...(name ? { name } : {}) };
    });
    const conns = vc > 1 ? resolveConnections(mergedSpecs, vc, first.span) : [];
    const repGroups = systems.length > 1 && mergedSpecs.some(c => Boolean(c.name))
        && systems.every(s => mergedSpecs.every((c, k) => !c.name || s.specs[k]?.name === c.name));

    const latestOf = (rel: ASTFunctionNode) => {
        let max: Fraction | null = null;
        for (const ep of endpointsOf(rel)) for (const t of temporalsOf(ep)) if (!max || t.t.compare(max) > 0) max = t.t.clone();
        return max ?? new Fraction();
    };
    const rels = systems.flatMap(s => s.rels)
        .map(r => ({ text: formatRelation(src, masked, r, plan.epLabels), latest: latestOf(r) }));

    const voices = Array.from({ length: vc }, (_, v) => {
        const name = systems.map(s => s.voices[v].name).find(Boolean) ?? "";
        const repName = Boolean(name) && systems.length > 1 && systems.every(s => s.voices[v].name === name);
        const maxRows = Math.max(0, ...systems.map(s => s.voices[v].lyrics.length));
        const rowNames = Array.from({ length: maxRows }, (_, r) => systems.map(s => s.voices[v].lyrics[r]?.name).find(Boolean) ?? "");
        const repRows = rowNames.map((rn, r) => Boolean(rn) && systems.length > 1 && systems.every(s => s.voices[v].lyrics[r]?.name === rn));
        const slotsByRow: LyricSlot[][] = Array.from({ length: maxRows }, () => []);
        const pieces: MergedPiece[] = [], lyricTimes: Fraction[] = [];

        systems.forEach((sys, si) => {
            const sv = sys.voices[v];
            for (const p of sv.pieces) {
                let text = collapseNewlines(slicePatched(src, p.span.start, p.span.end, plan.patches).trim());
                for (const label of p.labels) {
                    const mark = slicePatched(src, label.sourceSpan.start, label.sourceSpan.end, plan.patches).trim();
                    text += `${/\$[^\s(){},]+$/.test(text) ? " " : ""}${mark}`;
                }
                if (text) pieces.push({ text, barType: p.barType, t: p.t, end: p.end });
            }
            lyricTimes.push(...sv.lyricTimes);
            const nSlots = sv.lyricTimes.length;
            for (let r = 0; r < maxRows; r++) {
                const tokens = sv.lyrics[r]?.tokens;
                const count = tokens && si === systems.length - 1 ? tokens.length : nSlots;
                for (let k = 0; k < count; k++) slotsByRow[r].push(tokens && k < tokens.length ? tokens[k] : []);
            }
        });
        // 单音合并后也会成为多元素正文，断行时用花括号保护被切开的括号连音线
        const braced = systems.length > 1 || first.voices[v].braced;
        return { name, repName, braced, pieces, lyricTimes, lyrics: slotsByRow.map((slots, r) => ({ name: rowNames[r], repName: repRows[r], slots })) };
    });

    const perVoice = voices.map(v => {
        const map = new Map<string, { time: Fraction; index: number }>();
        let m0 = -1, m1 = -1;
        v.pieces.forEach((p, idx) => { if (p.barType < 0 && p.end.compare(p.t) > 0) { if (m0 < 0) m0 = idx; m1 = idx; } });
        if (m0 < 0) return map;
        v.pieces.forEach((p, idx) => {
            if (p.barType < 0) return;
            const cut = p.barType === 3 ? idx : idx + 1;
            if (m0 >= cut || m1 < cut || isBlocked(p.t)) return;
            const k = p.t.toString();
            if (!map.has(k) || p.barType !== 3) map.set(k, { time: p.t, index: cut });
        });
        return map;
    });

    const cuts: { time: Fraction; indices: number[] }[] = [];
    if (perVoice.length) {
        for (const [k, c] of perVoice[0]) {
            if (perVoice.every(m => m.has(k))) cuts.push({ time: c.time, indices: perVoice.map(m => m.get(k)!.index) });
        }
        cuts.sort((a, b) => a.time.compare(b.time));
    }
    return {
        span: { start: first.span.start, end: systems.at(-1)!.span.end }, sugar, callParts: first.callParts,
        explicitBreak: preserveCalls && systems.some((sys, i) => sys.explicitBreak
            || i > 0 && masked.slice(systems[i - 1].span.end, sys.span.start).includes("@")),
        explicitConn: systems.some(s => s.explicitConn), conns, repGroups,
        braceSpace: Math.max(...systems.map(s => s.braceSpace)), fontSize: first.fontSize, voices, rels, cuts,
    };
}

function formatHeader(prefix: "N" | "L" | "V{" | "V[", name = ""): string {
    if (prefix === "V{" || prefix === "V[") {
        const c = prefix === "V{" ? "}" : "]";
        if (!name) return `${prefix}${c}:`;
        return `${prefix}${/[\[\]{}%"\r\n\\]/.test(name) || name.trim() !== name ? quoteSourceString(name) : name}${c}:`;
    }
    if (!name) return `${prefix}:`;
    return `${prefix}(${/[(){}%"\r\n\\]/.test(name) || name.trim() !== name ? quoteSourceString(name) : name}):`;
}

function joinPieces(texts: readonly string[]): string {
    let out = "", prev = "";
    for (const text of texts) {
        if (!text) continue;
        if (prev && !prev.endsWith("(") && (text !== ")" || SYMBOL_TOKEN_END_RE.test(prev))) out += " ";
        out += text;
        prev = text;
    }
    return out;
}

function renderBlock(block: MergedBlock, chosen: readonly number[], eol: string): string {
    const cuts = chosen.map(i => block.cuts[i]);
    const relsBySys: string[][] = Array.from({ length: cuts.length + 1 }, () => []);
    for (const rel of block.rels) {
        const line = boundaryIndex(cuts, cut => cut.time.compare(rel.latest) <= 0);
        relsBySys[line].push(rel.text);
    }

    const startSpec = new Map(block.conns.map(c => [c.from, c] as const));
    const endVoices = new Set(block.conns.map(c => c.to));
    return relsBySys.map((relations, s) => {
        const prev = cuts[s - 1], next = cuts[s];
        // 普通谱面逐行输出，显式调用按相同的切点填回正文和歌词实参
        const parts: string[] = [];
        block.voices.forEach((v, vi) => {
            if (!block.callParts && block.voices.length > 1 && block.explicitConn) {
                const sp = startSpec.get(vi + 1);
                if (!block.conns.length && vi === 0) parts.push("V|:");
                else if (sp) parts.push(formatHeader(sp.kind === "brace" ? "V{" : "V[", s === 0 || block.repGroups ? sp.name : ""));
                else if (endVoices.has(vi)) parts.push("V|:");
            }

            const body = joinPieces(v.pieces.slice(prev?.indices[vi], next?.indices[vi]).map(p => p.text));
            if (block.callParts) parts.push(v.braced ? `{${body}}` : body);
            else if (block.sugar) parts.push(`${formatHeader("N", s === 0 || v.repName ? v.name : "")} ${body}`);
            else parts.push(body);

            if (!v.lyrics.length) return;
            const from = prev ? boundaryIndex(v.lyricTimes, t => t.compare(prev.time) < 0) : 0;
            const to = next ? boundaryIndex(v.lyricTimes, t => t.compare(next.time) < 0) : undefined;
            if (block.callParts) {
                for (const row of v.lyrics) parts.push(formatLyricSlice(row.slots, from, to, true) ?? '"@"');
                return;
            }
            const rows = v.lyrics.map(row => formatLyricSlice(row.slots, from, to));
            let last = rows.length - 1;
            while (last >= 0 && rows[last] === null) last--;
            v.lyrics.forEach((row, i) => {
                const name = s === 0 || row.repName ? row.name : "";
                if (i <= last || name) parts.push(`${formatHeader("L", name)} ${rows[i] ?? "@"}`);
            });
        });
        const body = block.callParts
            ? block.callParts.map((part, i) => part + (parts[i] ?? "")).join("")
            : parts.join(eol);
        return [body, ...relations].filter(Boolean).join(eol);
    }).join(block.explicitBreak ? `${eol}@br()${eol}` : `${eol}${eol}`);
}

function guardSugar(rendered: string, block: MergedBlock, masked: string, sugarSpans: readonly SourceSpan[], nextSugarStart: number, eol: string): string {
    if (!block.sugar || block.callParts) return rendered;
    let l = block.span.start - 1, lNl = 0;
    while (l >= 0 && /\s/.test(masked[l])) { if (masked[l] === "\n") lNl++; l--; }
    const lead = l >= 0 && lNl < 2 && sugarSpans.some(sp => sp.end - 1 === l) ? eol.repeat(2 - lNl) : "";

    let r = block.span.end, rNl = 0, trail = "";
    while (r < masked.length && /\s/.test(masked[r])) { if (masked[r] === "\n") rNl++; r++; }
    if (r < masked.length && r !== nextSugarStart) {
        if (sugarSpans.some(sp => sp.start === r) && rNl < 2) trail = eol.repeat(2 - rNl);
        else if (rNl === 0) trail = eol;
    }
    return `${lead}${rendered}${trail}`;
}

export function reflowLineBreaks(
    source: string,
    compiled: CompileScoreResult,
    { barsPerLine, ranges, preserveCalls = false, ...compileOptions }: ReflowLineBreaksOptions = {},
): SourceEdit[] {
    const err = compiled.diagnostics.find(d => d instanceof ErrorDiagnostic);
    if (err) throw err;
    if (!source.trim()) return [];

    const { maskedSource: masked } = compiled, { commentSpans } = preprocessSource(source);
    const { astToTemporal, columns, attachments } = compiled.lowering;
    const temporalsOf = createTemporalLookup(astToTemporal);
    const blocked: { start: Fraction; end: Fraction }[] = [];
    for (const col of columns) {
        for (const n of col) if (!n.T.isZero()) blocked.push({ start: n.t, end: n.t.clone().add(n.T) });
    }
    // 直接使用已生成的连梁端点。前倚音借时会推迟本音的起点，断行看宿主的记谱区间
    for (const beam of attachments) {
        if (!isLayoutAttachment(beam) || beam.kind !== "beam" || !beam.endPoints) continue;
        let start: Fraction | undefined, end: Fraction | undefined;
        for (const endpoint of beam.endPoints) {
            const { t, T } = endpoint.rootHost;
            const until = t.clone().add(T);
            if (!start || t.compare(start) < 0) start = t;
            if (!end || until.compare(end) > 0) end = until;
        }
        if (start && end && start.compare(end) < 0) blocked.push({ start, end });
    }

    const referencedNames = new Set<string>();
    const labels = new Map<ASTFunctionNode, ASTLabelNode>();
    const references = new Map<ASTFunctionNode, ASTFunctionNode[]>();
    const visit = (n: ASTNodeBase) => {
        if (n instanceof ASTLabelNode && n.target instanceof ASTFunctionNode) labels.set(n.target, n);
        if (n instanceof ASTFunctionNode) for (const ep of endpointsOf(n)) {
            if (ep.label && sourceSite(ep) !== sourceSite(n)) referencedNames.add(ep.label);
            groupFor(references, ep).push(n);
        }
        for (const c of n.children ?? []) visit(c);
    };
    visit(compiled.ast);

    // 合并为有序且互不重叠的开区间后二分；端点相接不合并，因为接点本身不被阻挡
    const merged: typeof blocked = [];
    for (const iv of blocked.sort((a, b) => a.start.compare(b.start))) {
        const last = merged.at(-1);
        if (!last || iv.start.compare(last.end) >= 0) merged.push({ ...iv });
        else if (iv.end.compare(last.end) > 0) last.end = iv.end;
    }
    const isBlocked = (at: Fraction) => {
        const k = boundaryIndex(merged, iv => iv.start.compare(at) < 0);
        return k > 0 && merged[k - 1].end.compare(at) > 0;
    };

    const { systems, gapsOk } = extractSystems(source, compiled, commentSpans, temporalsOf, preserveCalls);
    const rename = new Set<ASTFunctionNode>();
    const position = (ep: ASTFunctionNode) => sourceSite(labels.get(ep) ?? ep).start;
    const targets = [...new Set([...labels.keys(), ...references.keys()])].sort((a, b) => position(a) - position(b));
    let cursor = 0;
    const groups: SystemInfo[][] = [];
    groupLoop: for (const group of groupSystems(systems, gapsOk, ranges)) {
        const start = group[0].span.start, end = group.at(-1)!.span.end;
        const moving = new Set(group.flatMap(s => s.rels));
        const ends = [...moving].flatMap(endpointsOf);
        const fixed = new Set<ASTFunctionNode>(), local: ASTFunctionNode[] = [];
        for (const ep of ends) {
            const node = labels.get(ep) ?? ep;
            if (node.sourceSpan.start < start || node.sourceSpan.end > end || sourceSite(node) !== node.sourceSpan) fixed.add(ep);
        }
        // 按源码位置依次处理各组的端点。展开得到的同名标签和原样保留的引用都需要原名。
        while (cursor < targets.length) {
            const ep = targets[cursor], label = labels.get(ep);
            const span = sourceSite(label ?? ep);
            if (span.start >= end) break;
            cursor++;
            if (span.start < start) continue;
            // 跨声部分段会改变端点的源码顺序，组外的隐式连线无法同步补标签。
            const uses = references.get(ep);
            if (group[0].voices.length > 1 && uses?.some(rel => sourceSite(rel).start >= end
                && implicitEnds(masked, rel).includes(ep))) continue groupLoop;
            if (!label) continue;
            if (span !== label.sourceSpan) {
                if (referencedNames.has(label.label)) fixed.add(ep);
            } else if (uses?.some(rel => !moving.has(rel))) fixed.add(ep);
            else local.push(ep);
        }
        const used = new Set([...fixed].map(ep => ep.label));
        // 无法给外部端点补名，或两个不同端点都必须保留同一名称。
        if (used.has(undefined) || used.size !== fixed.size) continue;
        for (const ep of local) {
            if (used.has(ep.label)) rename.add(ep);
            used.add(ep.label);
        }
        for (const ep of ends) if (!ep.label) rename.add(ep);
        groups.push(group);
    }
    if (!groups.length) return [];

    const sugarSpans = systems.filter(s => s.sugar && !s.callParts).map(s => s.span);
    const plan = buildRelationPlan(source, labels, rename);
    const blocks = groups.map(g => buildBlock(source, masked, g, plan, temporalsOf, isBlocked, preserveCalls));
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    const fixedBars = barsPerLine && barsPerLine > 0 ? Math.trunc(barsPerLine) : 0;
    const chosen: number[][] = blocks.map(() => []);
    const breakBefore = new Set<number>();
    const render = (i: number) => {
        const block = blocks[i], next = blocks[i + 1];
        const text = renderBlock(block, chosen[i], eol);
        return guardSugar(text, block, masked, sugarSpans, next?.sugar ? next.span.start : -1, eol);
    };

    if (fixedBars > 0) {
        // 模板不同的显式调用分块输出，同一行内相邻的块仍共用小节计数
        let used = 0;
        blocks.forEach((b, i) => {
            const prev = blocks[i - 1];
            const boundary = prev?.voices[0].pieces.at(-1);
            const adjacent = boundary && (prev.callParts || b.callParts)
                && !/\S|\n\s*\n/.test(source.slice(prev.span.end, b.span.start))
                && !isBlocked(boundary.t) && prev.voices.every(v => {
                    const bar = v.pieces.at(-1);
                    return bar && bar.barType >= 0 && bar.barType !== 3 && bar.t.equals(boundary.t);
                });
            if (!adjacent) used = 0;
            if (used === fixedBars) {
                breakBefore.add(i);
                used = 0;
            }
            for (let c = fixedBars - used - 1; c < b.cuts.length; c += fixedBars) chosen[i].push(c);
            used = (used + b.cuts.length) % fixedBars + 1;
        });
    } else if (blocks.some(b => b.cuts.length > 0)) {
        const draftSpans: SourceSpan[] = [];
        let delta = 0;
        const flatEdits = blocks.map((b, i) => {
            const text = render(i);
            const start = b.span.start + delta;
            draftSpans.push({ start, end: start + text.length });
            delta += text.length - (b.span.end - b.span.start);
            return { span: b.span, text };
        });

        const draft = applySourceEditsToText(source, flatEdits);
        const { layout } = compileScore(draft, { ...compileOptions, horizontalOnly: "natural" });

        blocks.forEach((b, i) => {
            if (!b.cuts.length) return;
            const first = compiled.layout.hosts.find(({ node }) => inRange(node.ast, b.span.start, b.span.end));
            const line = first && compiled.layout.lineOf(first.node);
            const page = compiled.layout.pages.find(p => line !== undefined && line >= p.lineStart && line < p.lineEnd)?.config ?? DEFAULT_PAGE_CONFIG;
            const contentW = page.width - page.marginLeft - page.marginRight;
            const dSpan = draftSpans[i];
            const segBounds = Array.from({ length: b.cuts.length + 1 }, () => ({ left: Infinity, right: -Infinity }));
            let originLeft = b.sugar ? 0 : Infinity;

            for (const obj of layout.hosts) {
                if (obj.box.w <= 0 || !inRange(obj.node.ast, dSpan.start, dSpan.end)) continue;
                originLeft = Math.min(originLeft, obj.box.x);
                if (obj.node instanceof VoiceNameTemporal) continue;
                // 按对象谱面时间直接定位段号：同刻的普通小节线归左侧段，前反复线 |: 与起音事件归右侧段
                const isLeftBar = obj.node.mergeKey === MERGE_KEY_ANCHOR && (obj.node.ast as { type?: number }).type !== 3;
                let seg = boundaryIndex(b.cuts, cut => cut.time.compare(obj.node.t) < 0);
                if (!isLeftBar && b.cuts[seg]?.time.equals(obj.node.t)) seg++;
                segBounds[seg].left = Math.min(segBounds[seg].left, obj.box.x);
                segBounds[seg].right = Math.max(segBounds[seg].right, obj.box.x + obj.box.w);
            }
            if (!Number.isFinite(originLeft)) originLeft = 0;
            const repAny = b.callParts || b.repGroups || b.voices.some(v => v.repName || v.lyrics.some(l => l.repName));
            const firstLeft = segBounds.find(sb => Number.isFinite(sb.left))?.left ?? originLeft;
            const contPrefix = repAny ? Math.max(0, firstLeft - originLeft) : (b.voices.length > 1 ? b.braceSpace + b.fontSize * 0.45 : 0);
            chosen[i] = chooseLineBreaks(segBounds, contentW, { originLeft, continuationPrefix: contPrefix });
        });
    }

    const edits: SourceEdit[] = [];
    blocks.forEach((b, i) => {
        let text = render(i);
        let start = b.span.start;
        if (breakBefore.has(i)) {
            const prev = blocks[i - 1];
            start = prev.span.end;
            text = eol + (prev.explicitBreak ? "@br()" : "") + eol + text;
        }
        const trimmed = trimEdit(source, start, b.span.end, text);
        if (trimmed) edits.push(trimmed);
    });
    return edits;
}
