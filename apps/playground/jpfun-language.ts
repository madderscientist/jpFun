import { insertCompletionText, pickedCompletion, snippet, startCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import MarkdownIt from "markdown-it";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { EditorSelection, EditorState, RangeSetBuilder, StateEffect, StateField, type ChangeSpec, type StateCommand } from "@codemirror/state";
import { activateHover, closeHoverTooltip, Decoration, EditorView, hoverTooltip, keymap, showTooltip, ViewPlugin, type DecorationSet, type Tooltip } from "@codemirror/view";
import { analyzeScoreSyntax, parseGrammar, type ASTNodeBase, type Grammar, type SourceSpan, type SyntaxAnalysis, type SyntaxTokenKind } from "jpfun";
import { editorFunctions, expandFunction } from "@jpfun/editor-tools/edit";
import { argumentDoc, completionsAt, functionDefinitions as defByName, functionDoc, functionNodeAt, labelJumpAt as getLabelJump, labelSymbolAt, parameterCompletionEdit, parameterDocAt } from "@jpfun/editor-tools/language";

const mark = (kind: SyntaxTokenKind) => Decoration.mark({ class: `cm-jpfun-${kind}` });
const syntaxMarks: Partial<Record<SyntaxTokenKind, Decoration>> = {
    variable: mark("label"),
    length: mark("number"),
};

function analyze(state: EditorState) {
    const grammar = parseGrammar(state.doc.toString(), { functions: editorFunctions });
    const { syntax } = analyzeScoreSyntax(grammar);
    const builder = new RangeSetBuilder<Decoration>();
    for (const { kind, span } of syntax.tokens) {
        const decoration = syntaxMarks[kind] ??= mark(kind);
        builder.add(span.start, span.end, decoration);
    }
    return { syntax, grammar, ast: null, decorations: builder.finish() };
}

const setSemanticAst = StateEffect.define<ASTNodeBase | null>();

/** 高亮和防抖后的编译共用一次解析。收到 AST 后释放语法树，文档变化时两者一起失效 */
export const sourceField = StateField.define<{
    syntax: SyntaxAnalysis;
    grammar?: Grammar;
    ast: ASTNodeBase | null;
    decorations: DecorationSet;
}>({
    create: analyze,
    update(value, transaction) {
        if (transaction.docChanged) return analyze(transaction.state);
        for (const effect of transaction.effects) {
            if (effect.is(setSemanticAst)) return { ...value, grammar: undefined, ast: effect.value };
        }
        return value;
    },
    provide: field => EditorView.decorations.from(field, value => value.decorations),
});

export function publishSemanticAst(view: EditorView, ast: ASTNodeBase | null) {
    view.dispatch({ effects: setSemanticAst.of(ast) });
}

export const insertFormattedNewline: StateCommand = ({ state, dispatch }) => insertNewlineAndIndent({
    state,
    dispatch(transaction) {
        const next = transaction.state;
        const lines = new Set(next.selection.ranges.map(range => next.doc.lineAt(range.head).number - 1));
        const { tokens } = next.field(sourceField).syntax;
        const changes: ChangeSpec[] = [];
        for (let index = 0; index < tokens.length; index++) {
            const right = tokens[index];
            const line = next.doc.lineAt(right.span.start);
            if (!lines.has(line.number) || right.span.end > line.to) continue;
            if (right.kind === "punctuation" && next.sliceDoc(right.span.start, right.span.end) === ",") {
                const position = right.span.end;
                if (position < line.to && !/[\s)]/.test(next.sliceDoc(position, position + 1))) {
                    changes.push({ from: position, insert: " " });
                }
                continue;
            }
            const left = tokens[index - 1];
            if (!left || left.span.start < line.from || left.span.end !== right.span.start) continue;
            if (![left.kind, right.kind].every(kind => kind === "atom" || kind === "operator")) continue;
            const leftText = next.sliceDoc(left.span.start, left.span.end);
            const rightText = next.sliceDoc(right.span.start, right.span.end);
            if (leftText === "(" || rightText === ")" || /^[/.]+$/.test(rightText)) continue;
            changes.push({ from: right.span.start, insert: " " });
        }
        dispatch(changes.length ? state.update(transaction, { changes, sequential: true }) : transaction);
    },
});

//====== 补全与文档 ======//

const markdown = new MarkdownIt({ html: false });

function renderFunctionDoc(source: string) {
    const body = document.createElement("div");
    body.className = "cm-jpfun-doc-body";
    body.innerHTML = markdown.render(source);
    return body;
}

/** 悬浮框与行框之间留的缝，免得压住光标 */
const TOOLTIP_GAP = 4;
/** 鼠标离开 token 后，留给它走进悬浮框的时间 */
const HOVER_HIDE_DELAY = 250;
/** 判定「鼠标还在悬浮框上」时向外放宽的距离 */
const HOVER_KEEP_MARGIN = 8;

/** 去糖行：左边是等价写法，右边一个按钮把原文换成它 */
function desugarRow(view: EditorView, desugared: string, from: number, to: number) {
    const row = document.createElement("div");
    row.className = "cm-jpfun-desugar";
    const text = document.createElement("span");
    text.className = "cm-jpfun-desugar-text";
    text.textContent = desugared;
    const apply = document.createElement("button");
    apply.type = "button";
    apply.className = "cm-jpfun-desugar-apply";
    apply.textContent = "替换";
    apply.title = "用去糖后的写法替换原文";
    apply.addEventListener("click", () => {
        view.dispatch({ changes: { from, to, insert: desugared } });
        view.focus();
    });
    row.append(text, apply);
    return row;
}

/** 悬浮框统一结构：可选的去糖行 + 函数文档 */
function docTooltip(from: number, to: number, doc: string, desugared?: string): Tooltip {
    return {
        pos: from,
        end: to,
        above: true,   // 和 VS Code 一样浮在上方
        create: (view: EditorView) => {
            const dom = document.createElement("div");
            dom.className = "cm-jpfun-doc";
            if (desugared !== undefined) dom.append(desugarRow(view, desugared, from, to));
            dom.append(renderFunctionDoc(doc));
            return { dom, offset: { x: 0, y: TOOLTIP_GAP } };
        },
    };
}

function hoverAt(view: EditorView, boundary: number, side: -1 | 1): Tooltip | null {
    // CM 给的是离鼠标最近的字符边界，side < 0 表示鼠标在它左边那个字符上
    const pos = side < 0 ? boundary - 1 : boundary;
    const line = view.state.doc.lineAt(boundary);
    if (pos < line.from || pos >= line.to) return null;
    const { syntax, ast } = view.state.field(sourceField);
    const call = syntax.calls.find(item => pos >= item.nameSpan.start && pos < item.nameSpan.end);
    const def = call && defByName.get(call.name.toLowerCase());
    if (call && def) return docTooltip(call.nameSpan.start, call.nameSpan.end, functionDoc(def));

    // 写出来的调用已经由上面那条路径服务；这里只管语法糖展开出来的节点
    const node = ast && functionNodeAt(ast, pos);
    if (!node?.def) return null;
    const span = node.sourceSpan;
    // span 与某个显式调用完全重合，说明是写出来的，去糖行等于原文
    if (syntax.callsByStart.get(span.start)?.span.end === span.end) return null;
    const expanded = expandFunction(syntax.rawSource, syntax, node);
    const original = syntax.rawSource.slice(span.start, span.end);
    return docTooltip(span.start, span.end, functionDoc(node.def), expanded === original ? undefined : expanded);
}

function staysOnHover(view: EditorView, event: MouseEvent, tip: Tooltip) {
    const rect = view.dom.querySelector(".cm-tooltip-hover")?.getBoundingClientRect();
    if (rect && event.x >= rect.left - HOVER_KEEP_MARGIN && event.x <= rect.right + HOVER_KEEP_MARGIN
        && event.y >= rect.top - HOVER_KEEP_MARGIN && event.y <= rect.bottom + HOVER_KEEP_MARGIN) return true;
    const pos = view.posAtCoords(event, false);
    return pos >= tip.pos && pos <= (tip.end ?? tip.pos);
}

export function functionDocs(isHoverEnabled: () => boolean) {
    const functionHover = hoverTooltip((view, pos, side): Tooltip | null =>
        view.plugin(control)?.hover(pos, side) ?? null, { hideOnChange: true });

    const control = ViewPlugin.define(view => {
        const listeners = new AbortController();
        const { signal } = listeners;
        let opening: Tooltip | null = null;
        let pinned = false;
        let suppressed = false;
        const last = { x: 0, y: 0 };
        let hideTimer = -1;

        const active = () => view.state.field(functionHover.active)[0];
        const cancelHide = () => {
            if (hideTimer < 0) return;
            window.clearTimeout(hideTimer);
            hideTimer = -1;
        };
        const setDoc = (tip: Tooltip | null, manual = false) => {
            cancelHide();
            pinned = manual && !!tip;
            if (manual) suppressed = true;
            if (!tip) {
                if (active()) view.dispatch({ effects: closeHoverTooltip(functionHover) });
                return;
            }
            // activateHover 回调 hover 取走文档，锁住浮窗，鼠标才能移进去点「替换」
            opening = tip;
            try { activateHover(view, tip.pos, 1, { tooltip: functionHover }); } finally { opening = null; }
        };
        const hover = (pos: number, side: -1 | 1): Tooltip | null => {
            if (opening) return opening;
            setDoc(!suppressed && isHoverEnabled() ? hoverAt(view, pos, side) : null);
            return null;
        };

        view.dom.addEventListener("mousedown", () => { suppressed = true; }, { signal });
        view.dom.addEventListener("mouseleave", () => { if (!pinned) setDoc(null); }, { signal });
        view.dom.addEventListener("mousemove", event => {
            const tip = active();
            const moved = event.x !== last.x || event.y !== last.y;
            last.x = event.x;
            last.y = event.y;
            if (tip && pinned) return;
            if (moved) suppressed = false;
            if (!tip || staysOnHover(view, event, tip)) return cancelHide();
            if (hideTimer >= 0) return;
            hideTimer = window.setTimeout(() => {
                // CM 在浮窗开着时不重算悬停，移到相邻函数上时直接换成它的文档
                hideTimer = -1;
                if (!active()) return;
                const hit = view.posAndSideAtCoords(last);
                if (hit) hover(hit.pos, hit.assoc);
                else setDoc(null);
            }, HOVER_HIDE_DELAY);
        }, { signal });

        return {
            hover,
            showAtCursor() {
                const { head } = view.state.selection.main;
                setDoc(hoverAt(view, head, 1) ?? hoverAt(view, head, -1), true);
                return true;
            },
            dismiss() {
                if (!active()) return false;
                setDoc(null, true);
                return true;
            },
            destroy() { cancelHide(); listeners.abort(); },
        };
    });

    return [functionHover, control, keymap.of([
        { key: "Mod-.", run: view => view.plugin(control)?.showAtCursor() ?? false },
        { key: "Escape", run: view => view.plugin(control)?.dismiss() ?? false },
    ])];
}

const dismissParameter = StateEffect.define<void>();

function parameterTooltip(state: EditorState): Tooltip | null {
    const { empty, head } = state.selection.main;
    if (!empty) return null;
    const { syntax } = state.field(sourceField);
    const info = parameterDocAt(syntax.rawSource, syntax, head);
    if (!info) return null;
    return {
        pos: info.pos,
        above: false,
        create: () => {
            const dom = renderFunctionDoc(info.doc);
            dom.classList.add("cm-jpfun-parameter");
            return { dom };
        },
    };
}

const parameterField = StateField.define<Tooltip | null>({
    create: parameterTooltip,
    update: (value, transaction) => {
        if (transaction.effects.some(effect => effect.is(dismissParameter))) return null;
        return transaction.docChanged || transaction.selection ? parameterTooltip(transaction.state) : value;
    },
    provide: field => showTooltip.from(field),
});

/** 过滤仍按光标前缀，接受时用最新名称范围替换，保留已有等号和值 */
function applyParameterCompletion(view: EditorView, completion: Completion, from: number, to: number): void {
    const state = view.state;
    const edit = parameterCompletionEdit(state.field(sourceField).syntax, { start: from, end: to }, completion.label);
    view.dispatch({
        ...insertCompletionText(state, edit.text, edit.span.start, edit.span.end),
        annotations: pickedCompletion.of(completion),
    });
    // `@set` 第一阶段补出 `函数名.` 后，pickedCompletion 默认会收起弹窗，需主动唤起第二阶段补全
    if (edit.text.endsWith(".")) startCompletion(view);
}

function complete(context: CompletionContext): CompletionResult | null {
    const { syntax } = context.state.field(sourceField);
    const result = completionsAt(syntax.rawSource, syntax, context.pos);
    if (!result) return null;
    return {
        from: result.range.start,
        validFor: result.validFor,
        options: result.candidates.map(item => {
            const option: Completion = {
                label: item.label,
                type: item.kind === "symbol" ? "constant" : item.kind === "label" ? "variable" : item.kind,
                detail: item.detail,
                sortText: item.sortText,
            };
            if (item.kind === "function") {
                if (item.definition) option.info = () => renderFunctionDoc(functionDoc(item.definition!));
                const apply = snippet(`${item.label}(\${})`);
                option.apply = (view, completion, from, to) => {
                    // 右侧已有 `(` 时只替换名字，不重复补括号
                    if (view.state.sliceDoc(to, to + 1) === "(") {
                        view.dispatch({ ...insertCompletionText(view.state, item.label, from, to), annotations: pickedCompletion.of(completion) });
                        return;
                    }
                    apply(view, completion, from, to);
                    // `@set` 没有位置参数，补出括号后直接唤起第一阶段参数补全
                    if (item.label === "@set") startCompletion(view);
                };
                return option;
            }
            if (item.kind === "parameter") {
                option.info = () => renderFunctionDoc(argumentDoc(item.definition!, item.argument));
                option.apply = applyParameterCompletion;
            }
            return option;
        }),
    };
}

//====== 标签导航与重命名 ======//

/** 跳转修饰键：Windows/Linux 用 Ctrl，macOS 用 Cmd */
function jumpModifier(event: MouseEvent | KeyboardEvent) {
    return event.ctrlKey || event.metaKey;
}

/** 光标落在标签引用上时，算出它指的谱面对象写在源码哪里 */
function labelJumpAt(state: EditorState, pos: number) {
    const { syntax, ast } = state.field(sourceField);
    return getLabelJump(syntax.rawSource, syntax, pos, ast);
}

const setLabelLink = StateEffect.define<SourceSpan | null>();
const labelLinkMark = Decoration.mark({ class: "cm-jpfun-label-link" });

const labelLinkField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, transaction) {
        for (const effect of transaction.effects) {
            if (effect.is(setLabelLink)) {
                return effect.value
                    ? Decoration.set([labelLinkMark.range(effect.value.start, effect.value.end)])
                    : Decoration.none;
            }
        }
        return transaction.docChanged ? Decoration.none : value;
    },
    provide: field => EditorView.decorations.from(field),
});

/** 按住 Ctrl 时给鼠标下的可跳转标签加下划线，松开或移开就撤掉 */
const labelLinkControl = ViewPlugin.define(view => {
    const listeners = new AbortController();
    const signal = listeners.signal;
    let point: { x: number; y: number } | null = null;
    let shown: SourceSpan | null = null;

    const refresh = (held: boolean) => {
        const pos = held && point ? view.posAtCoords(point) : null;
        const next = pos === null ? null : labelJumpAt(view.state, pos)?.reference ?? null;
        if (next?.start === shown?.start && next?.end === shown?.end) return;
        shown = next;
        view.dispatch({ effects: setLabelLink.of(next) });
    };

    view.dom.addEventListener("mousemove", event => {
        point = { x: event.clientX, y: event.clientY };
        refresh(jumpModifier(event));
    }, { signal });
    view.dom.addEventListener("mouseleave", () => { point = null; refresh(false); }, { signal });
    const onModifier = (event: KeyboardEvent) => refresh(jumpModifier(event));
    window.addEventListener("keydown", onModifier, { signal });
    window.addEventListener("keyup", onModifier, { signal });
    window.addEventListener("blur", () => refresh(false), { signal });   // 切走窗口收不到 keyup

    return { destroy() { listeners.abort(); } };
});

/** 跳转后的光标位置。不能靠 click 事件通知：mousedown 里 preventDefault 后它未必派发 */
export const labelJumped = StateEffect.define<number>();

/** CodeMirror 默认 Ctrl+点击是加多光标，必须在 mousedown 就截断 */
const labelLinkClick = EditorView.domEventHandlers({
    mousedown(event, view) {
        if (event.button !== 0 || !jumpModifier(event)) return false;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        const jump = pos === null ? null : labelJumpAt(view.state, pos);
        if (!jump) return false;
        view.dispatch({
            selection: { anchor: jump.target.start },
            effects: [
                setLabelLink.of(null),
                labelJumped.of(jump.target.start),
                EditorView.scrollIntoView(jump.target.start, { y: "center" }),
            ],
        });
        view.focus();   // 截断后浏览器不会自己转移焦点
        return true;
    },
});

/** 重命名不弹输入框：把这一组变成多光标，直接打字就同步改 */
function renameLabel(view: EditorView) {
    const head = view.state.selection.main.head;
    const { syntax } = view.state.field(sourceField);
    const symbol = labelSymbolAt(syntax.rawSource, syntax, head);
    if (!symbol) return false;
    const ranges = [symbol.declaration, ...symbol.references];
    // 光标停在声明的 `@` 上时不落在任何名字区间内，退回第一个
    const main = ranges.findIndex(range => head >= range.start && head <= range.end);
    view.dispatch({
        selection: EditorSelection.create(
            ranges.map(range => EditorSelection.range(range.start, range.end)),
            Math.max(0, main),
        ),
    });
    return true;
}

export const jpFunLanguage = [
    EditorState.languageData.of(() => [{
        commentTokens: { line: "%" },
        closeBrackets: { brackets: ["(", "{", "[", "\""] },
        autocomplete: complete,
    }]),
    sourceField,
    parameterField,
    labelLinkField,
    labelLinkControl,
    labelLinkClick,
    keymap.of([
        { key: "F2", run: renameLabel },
        { key: "Escape", run: view => {
            if (!view.state.field(parameterField)) return false;
            view.dispatch({ effects: dismissParameter.of() });
            return true;
        } },
    ]),
    EditorView.baseTheme({
        ".cm-jpfun-comment": { color: "var(--syntax-comment)", fontStyle: "italic" },
        ".cm-jpfun-string": { color: "var(--syntax-string)" },
        ".cm-jpfun-function": { color: "var(--syntax-function)", fontWeight: "600" },
        ".cm-jpfun-label": { color: "var(--syntax-variable)" },
        ".cm-jpfun-property": { color: "var(--syntax-type)" },
        ".cm-jpfun-number": { color: "var(--syntax-number)" },
        ".cm-jpfun-boolean": { color: "var(--syntax-keyword)" },
        ".cm-jpfun-atom": { color: "var(--syntax-number)", fontWeight: "600" },
        ".cm-jpfun-operator": { color: "var(--syntax-keyword)" },
        ".cm-jpfun-punctuation": { color: "var(--syntax-comment)" },
        ".cm-jpfun-label-link": { textDecoration: "underline", cursor: "pointer" },
        ".cm-jpfun-doc": {
            display: "flex",
            flexDirection: "column",
            maxWidth: "min(480px, calc(100vw - 24px))",
            maxHeight: "260px",
            overflow: "hidden",
            whiteSpace: "normal",
        },
        ".cm-jpfun-desugar": {
            display: "flex",
            flexShrink: "0",
            alignItems: "flex-start",
            gap: "8px",
            maxHeight: "120px",
            padding: "8px 10px",
            overflow: "hidden",
            background: "var(--surface)",
            borderBottom: "1px solid var(--line-subtle)",
        },
        ".cm-jpfun-desugar-text": {
            flex: "1",
            minWidth: "0",
            color: "var(--syntax-function)",
            fontFamily: '"Cascadia Mono", "SFMono-Regular", Consolas, monospace',
            whiteSpace: "pre",     // 等价写法是代码，宁可横向滚动也不折行
            maxHeight: "94px",
            overflow: "auto",
            lineHeight: "1.5",     // 横向滚动使它成为裁剪容器，行高不够中文字形会被切掉
        },
        ".cm-jpfun-desugar-apply": {
            flexShrink: "0",
            padding: "1px 8px",
            border: "1px solid var(--line)",
            borderRadius: "4px",
            background: "transparent",
            color: "var(--ink)",
            font: "inherit",
            fontSize: "11px",
            whiteSpace: "nowrap",
            cursor: "pointer",
        },
        ".cm-jpfun-desugar-apply:hover": { background: "var(--editor-active)" },
        ".cm-jpfun-doc-body": {
            minHeight: "0",
            padding: "8px 10px",
            overflow: "auto",
            color: "var(--editor-muted)",
            whiteSpace: "normal",
            overflowWrap: "anywhere",
            lineHeight: "1.6",
        },
        ".cm-completionInfo:has(.cm-jpfun-doc-body)": {
            maxWidth: "min(480px, calc(100vw - 24px))",
            maxHeight: "300px",
            padding: "0",
            overflow: "auto",
        },
        ".cm-completionInfo-right-narrow, .cm-completionInfo-left-narrow": {
            left: "0 !important",
            right: "auto !important",
            top: "100% !important",
            bottom: "auto !important",
            width: "100%",
            boxSizing: "border-box",
        },
        ".cm-jpfun-doc-body p": { margin: "0 0 8px" },
        ".cm-jpfun-doc-body ul, .cm-jpfun-doc-body ol": { margin: "8px 0", paddingLeft: "20px" },
        ".cm-jpfun-doc-body li + li": { marginTop: "4px" },
        ".cm-jpfun-doc-body strong": { color: "var(--ink)" },
        ".cm-jpfun-doc-body code": { fontFamily: "inherit", background: "var(--editor-active)", borderRadius: "3px", padding: "1px 3px" },
        ".cm-jpfun-doc-body pre": { margin: "8px 0", padding: "8px", background: "var(--editor-active)", borderRadius: "4px", overflowX: "auto", whiteSpace: "pre" },
        ".cm-jpfun-doc-body pre code": { padding: "0", background: "transparent" },
        ".cm-jpfun-doc-body a": { color: "var(--syntax-function)" },
        ".cm-jpfun-doc-body > :last-child": { marginBottom: "0" },
        ".cm-jpfun-parameter": { maxWidth: "min(420px, calc(100vw - 24px))", maxHeight: "180px" },
        "&:not(.cm-focused) .cm-jpfun-parameter, &:has(.cm-tooltip-autocomplete) .cm-jpfun-parameter": { display: "none" },
    }),
];
