import { insertCompletionText, pickedCompletion, snippet, startCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import MarkdownIt from "markdown-it";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { EditorSelection, EditorState, RangeSetBuilder, StateEffect, StateField, type ChangeSpec, type StateCommand } from "@codemirror/state";
import { activateHover, closeHoverTooltips, Decoration, EditorView, hoverTooltip, keymap, showTooltip, ViewPlugin, type DecorationSet, type Tooltip } from "@codemirror/view";
import { analyzeScoreSyntax, type ASTNodeBase, type SourceSpan, type SyntaxTokenKind } from "jpfun";
import { editorFunctions, expandFunction } from "@jpfun/editor-tools/edit";
import { argumentDoc, completionsAt, functionDefinitions as defByName, functionDoc, functionNodeAt, labelJumpAt as getLabelJump, labelSymbolAt, parameterCompletionEdit, parameterDocAt as getParameterDoc } from "@jpfun/editor-tools/language";

const syntaxClasses: Record<SyntaxTokenKind, string> = {
    comment: "cm-jpfun-comment",
    string: "cm-jpfun-string",
    function: "cm-jpfun-function",
    variable: "cm-jpfun-label",
    label: "cm-jpfun-label",
    property: "cm-jpfun-property",
    number: "cm-jpfun-number",
    boolean: "cm-jpfun-boolean",
    length: "cm-jpfun-number",
    atom: "cm-jpfun-atom",
    operator: "cm-jpfun-operator",
    punctuation: "cm-jpfun-punctuation",
};

function analyze(state: EditorState) {
    const analysis = analyzeScoreSyntax(state.doc.toString(), { functions: editorFunctions }).syntax;
    const builder = new RangeSetBuilder<Decoration>();
    for (const token of analysis.tokens) {
        builder.add(token.span.start, token.span.end, Decoration.mark({ class: syntaxClasses[token.kind] }));
    }
    return { analysis, decorations: builder.finish() };
}

const syntaxField = StateField.define({
    create: analyze,
    update: (value, transaction) => transaction.docChanged ? analyze(transaction.state) : value,
    provide: field => EditorView.decorations.from(field, value => value.decorations),
});

export function sourceSyntax(state: EditorState) {
    return state.field(syntaxField).analysis;
}

export const insertFormattedNewline: StateCommand = ({ state, dispatch }) => insertNewlineAndIndent({
    state,
    dispatch(transaction) {
        const next = transaction.state;
        const lines = new Set(next.selection.ranges.map(range => next.doc.lineAt(range.head).number - 1));
        const { tokens } = sourceSyntax(next);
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

//====== 语义层（防抖产物） ======//

const setSemanticAst = StateEffect.define<ASTNodeBase | null>();

/** AST 来自防抖后的编译，文档一变就作废，否则会用过期 span 定位 */
const semanticField = StateField.define<ASTNodeBase | null>({
    create: () => null,
    update(value, transaction) {
        for (const effect of transaction.effects) if (effect.is(setSemanticAst)) return effect.value;
        return transaction.docChanged ? null : value;
    },
});

export function publishSemanticAst(view: EditorView, ast: ASTNodeBase | null) {
    view.dispatch({ effects: setSemanticAst.of(ast) });
}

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
    const syntax = sourceSyntax(view.state);
    const calls = syntax.calls;
    const call = calls.find(item => pos >= item.nameSpan.start && pos < item.nameSpan.end);
    const def = call && defByName.get(call.name.toLowerCase());
    if (call && def) return docTooltip(call.nameSpan.start, call.nameSpan.end, functionDoc(def));

    // 写出来的调用已经由上面那条路径服务；这里只管语法糖展开出来的节点
    const ast = view.state.field(semanticField);
    const node = ast && functionNodeAt(ast, pos);
    if (!node?.def) return null;
    const span = node.sourceSpan;
    // span 与某个显式调用完全重合，说明是写出来的，去糖行等于原文
    if (calls.some(item => item.span.start === span.start && item.span.end === span.end)) return null;
    return docTooltip(
        span.start,
        span.end,
        functionDoc(node.def),
        expandFunction(view.state.doc.toString(), syntax, node),
    );
}

let locking = false;

const functionHover = hoverTooltip((view, pos, side) => {
    if (view.plugin(hoverControl)?.suppressed) return null;
    if (locking) return hoverAt(view, pos, side);
    // 借 CM 的触发时机与定位，但必须开成 locked 悬浮框：否则鼠标一离开 token 就被 CM 关掉，根本走不进去
    locking = true;
    try { activateHover(view, pos, side, { tooltip: functionHover }); } finally { locking = false; }
    return null;
}, { hideOnChange: true });

function staysOnHover(view: EditorView, event: MouseEvent) {
    const rect = view.dom.querySelector(".cm-tooltip-hover")?.getBoundingClientRect();
    if (rect && event.x >= rect.left - HOVER_KEEP_MARGIN && event.x <= rect.right + HOVER_KEEP_MARGIN
        && event.y >= rect.top - HOVER_KEEP_MARGIN && event.y <= rect.bottom + HOVER_KEEP_MARGIN) return true;
    const pos = view.posAtCoords(event, false);
    return view.state.field(functionHover.active).some(tip => pos >= tip.pos && pos <= (tip.end ?? tip.pos));
}

/** 悬浮框的开关时机：点击后不再唤起，离开 token 后延时关闭，好让鼠标有机会走进去 */
const hoverControl = ViewPlugin.define(view => {
    const listeners = new AbortController();
    const signal = listeners.signal;
    let suppressed = false;
    let last = { x: 0, y: 0 };
    let hideTimer = -1;

    const cancelHide = () => { window.clearTimeout(hideTimer); hideTimer = -1; };
    const hide = () => {
        cancelHide();
        if (view.state.field(functionHover.active).length) view.dispatch({ effects: closeHoverTooltips });
    };

    view.dom.addEventListener("mousedown", () => { suppressed = true; }, { signal });
    view.dom.addEventListener("mouseleave", hide, { signal });
    view.dom.addEventListener("mousemove", event => {
        if (event.x !== last.x || event.y !== last.y) suppressed = false;   // 鼠标真的挪了窝
        last = { x: event.x, y: event.y };
        if (!view.state.field(functionHover.active).length || staysOnHover(view, event)) return cancelHide();
        if (hideTimer < 0) hideTimer = window.setTimeout(() => {
            hide();
            // CM 在悬浮框开着时不重算 hover，关掉后得自己补一次，否则停在相邻函数上不出新的
            const hit = view.posAndSideAtCoords(last);
            if (hit) activateHover(view, hit.pos, hit.assoc, { tooltip: functionHover });
        }, HOVER_HIDE_DELAY);
    }, { signal });

    return {
        get suppressed() { return suppressed; },
        destroy() { cancelHide(); listeners.abort(); },
    };
});

/** calls 按起点升序且同级不重叠，所以最后一个命中的必然是最内层 */
export function parameterDocAt(state: EditorState): { pos: number; doc: string } | null {
    if (!state.selection.main.empty) return null;
    return getParameterDoc(state.doc.toString(), sourceSyntax(state), state.selection.main.head);
}

const dismissParameter = StateEffect.define<void>();

function parameterTooltip(state: EditorState): Tooltip | null {
    const info = parameterDocAt(state);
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
    const edit = parameterCompletionEdit(sourceSyntax(state), { start: from, end: to }, completion.label);
    view.dispatch({
        ...insertCompletionText(state, edit.text, edit.span.start, edit.span.end),
        annotations: pickedCompletion.of(completion),
    });
    // `@set` 第一阶段补出 `函数名.` 后，pickedCompletion 默认会收起弹窗，需主动唤起第二阶段补全
    if (edit.text.endsWith(".")) startCompletion(view);
}

function complete(context: CompletionContext): CompletionResult | null {
    const result = completionsAt(context.state.doc.toString(), sourceSyntax(context.state), context.pos);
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
    return getLabelJump(state.doc.toString(), sourceSyntax(state), pos, state.field(semanticField));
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
    const symbol = labelSymbolAt(view.state.doc.toString(), sourceSyntax(view.state), head);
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
    syntaxField,
    semanticField,
    parameterField,
    functionHover,
    hoverControl,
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