import { ASTFunctionNode, ASTNodeBase, type LengthValue, type ParserContext, type SourceSpan } from "../ASTtypes.js";
import type { GrammarNode, GrammarSugarNode } from "../../parser/grammarType.js";
import { Diagnostic, ErrorDiagnostic, WarningDiagnostic } from "../../diagnostic.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { Track } from "../../lowering/track.js";
import type { TemporalNodeBase } from "../temporal.js";
import { TieLayoutAttachment, TieNode } from "./index.js";

interface OpenTie {
    readonly open: TieMarkNode;
    readonly firstIndex: number;
}

interface TieDomain {
    readonly endpoints: TemporalNodeBase[];
    readonly stack: OpenTie[];
}

const pairSpan = (open: SourceSpan, close: SourceSpan): SourceSpan =>
    open.start <= close.end ? { start: open.start, end: close.end } : open;

function createTieObserver(ctx: LoweringContext) {
    const domains = new Map<Track, Map<symbol, TieDomain>>();
    const issues: Diagnostic[] = [];
    // 所有括号诊断统一在收尾上报，避免被外层非法宿主/子项（如 `(1 3)<4`）吞进隔离域时先吐出伴生误报
    ctx.deferFinalize(result => {
        for (const diag of issues) {
            if (diag instanceof ErrorDiagnostic) throw diag;
            result.diagnostics.push(diag);
        }
        for (const byScope of domains.values()) {
            for (const { stack } of byScope.values()) {
                for (const { open } of stack) {
                    const msg = "连音线括号未闭合：缺少右括号 ')'";
                    if (open.strict) throw new ErrorDiagnostic("E_TIE_UNCLOSED", msg, open.sourceSpan);
                    result.diagnostics.push(new WarningDiagnostic("W_TIE_UNCLOSED", msg, open.sourceSpan));
                }
            }
        }
    });
    return {
        domains,
        issues,
        onTemporal(event: TemporalNodeBase) {
            if (!event.visual) return;
            const domain = domains.get(event.track)?.get(ctx.scope);
            if (!domain?.stack.length) return;
            const target = ASTFunctionNode.findLabelable(event.ast);
            const endpoint = target ? ctx.getTemporalNodes(target).at(-1) : undefined;
            if (endpoint?.visual && endpoint.track === event.track) domain.endpoints.push(endpoint);
        },
    };
}

/** 括号连音线 `(` / `)` 的零时长节点：按 (track, scope) 实时匹配番茄栈并原位提交附件 */
export class TieMarkNode extends ASTNodeBase {
    readonly strict: boolean;

    constructor(
        sourceSpan: SourceSpan,
        readonly kind: "open" | "close",
        ctx: ParserContext,
        readonly height: number,
        readonly level: number,
    ) {
        super(sourceSpan, null);
        this.strict = Boolean(ctx.variables.strict);
    }

    override loweringEnter(ctx: LoweringContext, track: Track) {
        const { domains, issues } = ctx.useTemporalObserver(createTieObserver);

        let byScope = domains.get(track);
        let domain = byScope?.get(ctx.scope);
        if (this.kind === "open") {
            if (!byScope) domains.set(track, byScope = new Map());
            if (!domain) byScope.set(ctx.scope, domain = { endpoints: [], stack: [] });
            domain.stack.push({ open: this, firstIndex: domain.endpoints.length });
            return [];
        }

        if (!domain?.stack.length) {
            const msg = "多余的连音线右括号 ')'：前面没有匹配的 '('";
            issues.push(this.strict
                ? new ErrorDiagnostic("E_TIE_UNMATCHED_CLOSE", msg, this.sourceSpan)
                : new WarningDiagnostic("W_TIE_UNMATCHED_CLOSE", msg, this.sourceSpan));
            return [];
        }

        const { endpoints, stack } = domain;
        const emit = ({ open }: OpenTie, first: TemporalNodeBase, last: TemporalNodeBase) => {
            ctx.addAttachment(
                new TieLayoutAttachment([first, last], open.height, open.level, pairSpan(open.sourceSpan, this.sourceSpan)),
            );
        };
        const top = stack[stack.length - 1];
        const last = endpoints.at(-1);
        const topHas = top.firstIndex < endpoints.length;
        const topValid = topHas && endpoints[top.firstIndex] !== last;
        // 番茄连续连音唯一 FIFO 例外：栈顶仅含单个端点（如 (1 (2) 3)）且次栈顶可与当前右括号成对
        if (!topValid && topHas && stack.length >= 2) {
            const second = stack[stack.length - 2];
            if (second.firstIndex < endpoints.length && endpoints[second.firstIndex] !== last) {
                stack.splice(stack.length - 2, 1);
                emit(second, endpoints[second.firstIndex], last!);
                return [];
            }
        }
        stack.pop();
        if (topValid) emit(top, endpoints[top.firstIndex], last!);
        else {
            const strict = top.open.strict || this.strict;
            const span = pairSpan(top.open.sourceSpan, this.sourceSpan);
            if (topHas) {
                const msg = "连音线括号内只有一个有效端点，无法形成连音线";
                issues.push(strict
                    ? new ErrorDiagnostic("E_TIE_SINGLE_ENDPOINT", msg, span)
                    : new WarningDiagnostic("W_TIE_SINGLE_ENDPOINT", msg, span));
            } else {
                const msg = "连音线括号内没有可连接的音符";
                issues.push(strict
                    ? new ErrorDiagnostic("E_TIE_EMPTY", msg, span)
                    : new WarningDiagnostic("W_TIE_EMPTY", msg, span));
            }
        }
        if (!stack.length) endpoints.length = 0;
        return [];
    }

    override toString() {
        return this.kind === "open" ? "(" : ")";
    }
}

function deSugarTieRelation(ctx: ParserContext, nodes: (GrammarNode | number)[], at: number) {
    const sugar = nodes[at] as GrammarSugarNode;
    const kind = sugar.data as "open" | "close";
    const [height, level] = kind === "open"
        ? TieNode.def.args!.map(def => Math.max(0, ctx.length2px((ctx.variables[`tie.${def.name}`] ?? def.default) as LengthValue)))
        : [0, 0];
    ctx.pushNode(new TieMarkNode(sugar.span, kind, ctx, height, level));
    return at + 1;
}

export function deSugarTieAtom(source: string, start: number) {
    const ch = source[start];
    if (ch !== "(" && ch !== ")") return null;
    return {
        next: start + 1,
        node: {
            kind: "sugar" as const,
            data: ch === "(" ? "open" : "close",
            span: { start, end: start + 1 },
            syntaxKind: "operator" as const,
            relation: deSugarTieRelation,
        },
    };
}
