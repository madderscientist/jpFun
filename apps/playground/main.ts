import { redo, undo } from "@codemirror/commands";
import type { EditorState, Transaction } from "@codemirror/state";
import {
    CanvasTextMeasurer,
    CompilationError,
    Diagnostic,
    ErrorDiagnostic,
    compileScore,
    lowerScore,
    type NotationFactory,
    type SourceEdit,
} from "jpfun";
import { createDiagnosticsController } from "./diagnostics.js";
import { equalMeasureSolver } from "./equal-measure.js";
import {
    createDocumentController,
    isSupportedScoreFile,
    loadDraftSource,
} from "./document.js";
import { PLAYGROUND_EXAMPLE } from "./example.js";
import { createSourceEditor, revealSourcePosition, sourceEditTransaction } from "./editor.js";
import { publishSemanticAst, sourceField } from "./jpfun-language.js";
import { pitchChange, type PitchOperation } from "./pitch.js";
import { createDropdown, readStoredValue, requiredElement, storeValue } from "./platform.js";
import {
    createPreviewController,
    type ImageExportFormat,
    type PreviewController,
} from "./preview.js";
import { initializeTheme } from "./theme.js";
import { createWorkspaceController, type LeftTab } from "./workspace.js";
import type { PlaybackController } from "./playback.js";
import type { VisualEditController } from "./visual/controller.js";
import {
    createScoreEditor, editorFunctions, reflowLineBreaks,
    type ScoreChange, type ScoreEditResult, type ScoreEditor,
} from "@jpfun/editor-tools/edit";

const POSSIBLE_SCORE_MIME_TYPES = new Set([
    "",
    "application/octet-stream",
    "application/vnd.recordare.musicxml",
    "application/vnd.recordare.musicxml+xml",
    "application/xml",
    "application/x-zip-compressed",
    "application/zip",
    "application/x-midi",
    "audio/mid",
    "audio/midi",
    "audio/x-midi",
    "text/plain",
    "text/xml",
]);

const editorHost = requiredElement<HTMLElement>("#sourceEditor");
const autoFormat = requiredElement<HTMLInputElement>("#autoFormat");
const hoverDocs = requiredElement<HTMLInputElement>("#hoverDocs");
const statusMessage = requiredElement<HTMLElement>("#statusMessage");
const layoutStats = requiredElement<HTMLElement>("#layoutStats");
const layoutTime = requiredElement<HTMLElement>("#layoutTime");
const sourceSize = requiredElement<HTMLElement>("#sourceSize");
const sourceName = requiredElement<HTMLElement>("#sourceName");
const fileDirty = requiredElement<HTMLElement>("#fileDirty");
const exportButton = requiredElement<HTMLButtonElement>("#exportButton");
const exportMenu = requiredElement<HTMLElement>("#exportMenu");
const exportPpiInput = requiredElement<HTMLInputElement>("#exportPpi");
const exportFormatButtons = [...exportMenu.querySelectorAll<HTMLButtonElement>("[data-export-format]")];
const dropOverlay = requiredElement<HTMLElement>("#dropOverlay");
const dropTitle = requiredElement<HTMLElement>("#dropTitle");
const dropDetail = requiredElement<HTMLElement>("#dropDetail");

let fatal = false;
let renderTimer: number | undefined;
// 写入编辑器后会立即同步重编译时置位，onDocChanged 跳过仅为防抖排版准备的中间态
let renderingImmediately = false;
let dropFeedbackTimer: number | undefined;
let preview: PreviewController;
let documents: ReturnType<typeof createDocumentController>;
let playback: PlaybackController | undefined;
let visualEdit: VisualEditController | undefined;
let latest: ScoreEditor | null = null;
let playbackSource: string | null = null;
let playbackDiagnostics: readonly Diagnostic[] = [];
// 排版必须按最终绘制的字体测量，否则字形宽度会与盒子对不上
const textMeasurer = new CanvasTextMeasurer(document.createElement("canvas").getContext("2d")!);
const equalMeasure = requiredElement<HTMLInputElement>("#equalMeasure");
const jianpuNotation = requiredElement<HTMLInputElement>("#jianpuNotation");
const staffNotation = requiredElement<HTMLInputElement>("#staffNotation");
// 五线谱画法带着字形，勾选后才加载，加载完成前按简谱排版
let staffModule: typeof import("@jpfun/staff") | undefined;
const compileOptions = {
    functions: editorFunctions,
    textMeasurer,
    get solver() { return equalMeasure.checked ? equalMeasureSolver : undefined; },
    get notation(): NotationFactory | undefined {
        if (!staffNotation.checked || !staffModule) return undefined;
        return jianpuNotation.checked ? staffModule.staffOverJianpu : staffModule.staff;
    },
};
// 两种记谱法至少保留一种：取消最后一种时恢复勾选，不再存储与重排
for (const input of [jianpuNotation, staffNotation]) {
    input.addEventListener("change", event => {
        if (jianpuNotation.checked || staffNotation.checked) return;
        input.checked = true;
        event.stopImmediatePropagation();
    });
}
for (const [input, key] of [
    [autoFormat, "jpfun-auto-format"],
    [hoverDocs, "jpfun-hover-docs"],
    [equalMeasure, "jpfun-equal-measure"],
    [jianpuNotation, "jpfun-jianpu-notation"],
    [staffNotation, "jpfun-staff-notation"],
] as const) {
    const stored = readStoredValue(key);
    if (stored) input.checked = stored === "on";
    input.addEventListener("change", () => storeValue(key, input.checked ? "on" : "off"));
}
equalMeasure.addEventListener("change", relayout);
jianpuNotation.addEventListener("change", relayout);
staffNotation.addEventListener("change", relayout);
initializeTheme();
const editor = createSourceEditor({
    parent: editorHost,
    doc: loadDraftSource(PLAYGROUND_EXAMPLE),
    isAutoFormatEnabled: () => autoFormat.checked,
    isHoverEnabled: () => hoverDocs.checked,
    onCompile: compileAndRender,
    onDocChanged(changes) {
        documents.sourceChanged();
        preview.invalidateNavigation();
        latest = null;
        playbackSource = null;
        playbackDiagnostics = [];
        playback?.invalidate();
        visualEdit?.onInvalidated(changes);
        updateSourceSize();
        if (renderingImmediately) return;
        diagnostics.render([]);
        scheduleRender();
    },
    onCursorClick(position) {
        preview.focusSourcePosition(position);
    },
});
documents = createDocumentController({
    getSource: source,
    importFile: async file => (await import("./score-import.js")).importScoreFile(file),
    replaceSource(nextSource) {
        editor.dispatch({
            changes: { from: 0, to: editor.state.doc.length, insert: nextSource },
            selection: { anchor: 0 },
            scrollIntoView: true,
        });
    },
    onStateChanged(fileName, dirty) {
        sourceName.textContent = fileName;
        fileDirty.hidden = !dirty;
    },
    onError(action, error) {
        showStatusError(`${action}失败`, error);
    },
});

function inspectDraggedFiles(dataTransfer: DataTransfer | null) {
    const items = [...(dataTransfer?.items ?? [])].filter(item => item.kind === "file");
    const files = [...(dataTransfer?.files ?? [])];
    if (files.length === 0) {
        for (const item of items) {
            const file = item.getAsFile();
            if (file) files.push(file);
        }
    }
    const count = files.length || items.length;
    return {
        files,
        count,
        name: files[0]?.name ?? items[0]?.webkitGetAsEntry()?.name,
        type: (files[0]?.type ?? items[0]?.type ?? "").toLowerCase(),
        hasFile: count > 0 || dataTransfer?.types.includes("Files") === true,
    };
}

function updateDropOverlay(dataTransfer: DataTransfer | null) {
    window.clearTimeout(dropFeedbackTimer);
    dropFeedbackTimer = void 0;
    const { count, name, type, hasFile } = inspectDraggedFiles(dataTransfer);
    const supported = !!name && isSupportedScoreFile({ name });
    const accepted = hasFile && count <= 1 && supported;
    const rejected = count > 1 || !!name && !supported
        || count === 1 && !name && !POSSIBLE_SCORE_MIME_TYPES.has(type);
    dropOverlay.hidden = !hasFile;
    dropOverlay.dataset.state = accepted ? "accepted" : rejected ? "rejected" : "pending";
    dropTitle.textContent = accepted ? "松开即可导入" : rejected ? "无法导入此文件" : "松开以检查文件";
    dropDetail.textContent = count > 1
        ? "一次只能导入一个曲谱"
        : accepted
        ? name
        : "支持 .jpfun、.mid、.midi、.musicxml、.mxl 和 .xml";
    if (dataTransfer) dataTransfer.dropEffect = rejected ? "none" : "copy";
    return hasFile;
}

document.addEventListener("dragover", event => {
    if (!updateDropOverlay(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
}, { capture: true });
document.addEventListener("dragleave", event => {
    if (event.relatedTarget === null && dropFeedbackTimer === undefined) dropOverlay.hidden = true;
});
document.addEventListener("drop", event => {
    const { files, hasFile } = inspectDraggedFiles(event.dataTransfer);
    if (!hasFile) return;
    event.preventDefault();
    event.stopPropagation();
    const file = files[0];
    if (files.length === 1 && isSupportedScoreFile(file)) {
        dropOverlay.hidden = true;
        void documents.openFile(file);
        return;
    }
    const reason = files.length > 1
        ? "一次只能导入一个曲谱"
        : `不支持的文件类型：${file?.name ?? "未知文件"}`;
    dropOverlay.hidden = false;
    dropOverlay.dataset.state = "rejected";
    dropTitle.textContent = "文件已拒绝";
    dropDetail.textContent = reason;
    dropFeedbackTimer = window.setTimeout(() => {
        dropOverlay.hidden = true;
        dropFeedbackTimer = void 0;
    }, 1500);
    showStatusError("文件已拒绝", reason);
}, { capture: true });

async function activateTab(tab: LeftTab) {
    if (tab !== "playback") playback?.setActive(false);
    if (tab !== "visual") visualEdit?.setActive(false);
    try {
        let controller;
        if (tab === "playback") controller = playback ?? await loadPlayback();
        else if (tab === "visual") controller = visualEdit ?? await loadVisualEdit();
        if (workspace.getSourceTab() === tab) controller?.setActive(true);
    } catch (error) {
        if (workspace.getSourceTab() !== tab) return;
        workspace.revealSource();
        showStatusError(tab === "playback" ? "播放加载失败" : "交互编辑加载失败", error);
    }
}

async function loadVisualEdit() {
    const { createVisualEditController } = await import("./visual/controller.js");
    if (workspace.getSourceTab() !== "visual") return;
    return visualEdit ??= createVisualEditController({
        ensureCompiled,
        compileOptions,
        applyEdits: commitCheckedEdits,
        onUndo: () => !editor.composing && undo({ state: editor.state, dispatch: writeAndRender }),
        onRedo: () => !editor.composing && redo({ state: editor.state, dispatch: writeAndRender }),
        onHighlightsChanged: preview.showVisualHighlights,
        onRevealInSource(span) {
            workspace.revealSource();
            revealSourcePosition(editor, { from: span.start, to: span.end }, true);
        },
        onStatusError: showStatusError,
    });
}

async function loadPlayback() {
    const { createPlaybackController } = await import("./playback.js");
    return playback ??= createPlaybackController({
        requestPlan: ensurePlaybackPlan,
        showDiagnostics: () => workspace.showResult("problems"),
        getFileName: currentFileName,
        onScorePosition: preview.showPlaybackPosition,
    });
}

const workspace = createWorkspaceController(editor, {
    onSourceTabReselect: () => void documents.open(),
    onSourceTabChanged: activateTab,
});
preview = createPreviewController({
    onError: showError,
    onNavigateSource(range, select) {
        if (workspace.getSourceTab() !== "source") return;
        revealSourcePosition(editor, range, select);
    },
    onSeekPlayback: scoreTime => playback?.seekScoreTime(scoreTime),
    isPlaybackActive: () => playback?.active ?? false,
    isVisualEditActive: () => visualEdit?.active ?? false,
    onVisualClick: (x, y, tolerance, page, extend) => visualEdit?.handlePreviewClick(x, y, tolerance, page, extend),
});
const diagnostics = createDiagnosticsController({
    editor,
    showSource: workspace.revealSource,
});

function source(): string {
    return editor.state.field(sourceField).syntax.rawSource;
}

function currentFileName(): string {
    return sourceName.textContent || "score.jpfun";
}

function updateSourceSize() {
    sourceSize.textContent = `${editor.state.doc.length} 字符`;
}

function showStatusError(message: string, detail: unknown) {
    statusMessage.dataset.state = "error";
    statusMessage.textContent = message;
    statusMessage.title = String(detail);
}

/** 带 span 的诊断走正常列表才能点击跳转，其余错误作为带标签的首行显示 */
function renderFailure(base: readonly Diagnostic[], error: unknown, label: string) {
    const cause = error instanceof CompilationError ? error.cause : error;
    if (cause instanceof Diagnostic) diagnostics.render(base.includes(cause) ? base : [...base, cause]);
    else diagnostics.render(base, { label, message: String(error) });
}

function showError(error: unknown) {
    fatal = true;
    const text = String(error);
    latest = null;
    playbackSource = null;
    playbackDiagnostics = [];
    playback?.setError("请先修复排版错误");
    preview.showError(text);
    publishSemanticAst(editor, null);
    renderFailure(error instanceof CompilationError ? error.diagnostics : [], error, "排版中断");
    showStatusError("排版失败", text);
    layoutStats.textContent = "布局 0 个对象";
    workspace.showResult("problems");
}

function updateDocumentStatus() {
    const combined = [...(latest?.compiled.diagnostics ?? []), ...playbackDiagnostics];
    diagnostics.render(combined);
    const playbackFailed = playbackDiagnostics.some(item => item instanceof ErrorDiagnostic);
    statusMessage.dataset.state = playbackFailed ? "error" : combined.length === 0 ? "ok" : "warning";
    statusMessage.textContent = combined.length === 0 ? "排版完成" : `${combined.length} 条诊断`;
    statusMessage.title = "";
}

function ensurePlaybackPlan(current = ensureCompiled()) {
    if (!current || !playback) return false;
    if (playbackSource === current.source) return playback.hasPlan;
    playbackSource = current.source;
    playbackDiagnostics = [];
    try {
        playbackDiagnostics = playback.setScore(current.compiled.lowering);
        return true;
    } catch (error) {
        if (error instanceof CompilationError) playbackDiagnostics = error.diagnostics;
        else if (error instanceof Diagnostic) playbackDiagnostics = [error];
        playback.setError(`播放编译失败：${String(error)}`, playbackDiagnostics.length > 0);
        return false;
    } finally {
        updateDocumentStatus();
    }
}

function ensureCompiled() {
    if (!latest || latest.source !== source()) compileAndRender();
    return latest;
}

function compileDocument(state: EditorState, next?: ScoreEditResult["next"]) {
    const { syntax, grammar } = state.field(sourceField);
    const source = syntax.rawSource;
    const result = next?.compiled.rawSource === source ? next : { compiled: compileScore(grammar ?? source, compileOptions) };
    return createScoreEditor(source, { ...compileOptions, syntax, ...result });
}

/** 用事务内已解析的新文档试编译，通过才提交同一笔修改 */
function commitCheckedEdits(original: string, change: readonly SourceEdit[] | ScoreChange, next?: ScoreEditResult["next"]): boolean {
    const transaction = sourceEditTransaction(editor, original, change);
    if (!transaction) return false;
    const checked = compileDocument(transaction.state, next);
    const error = checked.compiled.diagnostics.find(item => item instanceof ErrorDiagnostic);
    if (error) throw error;
    writeAndRender(transaction, checked);
    return true;
}

/** 提交修改或撤销、重做后立即刷新，跳过防抖排版 */
function writeAndRender(transaction: Transaction, checked?: ScoreEditor) {
    renderingImmediately = true;
    try {
        editor.dispatch(transaction);
    } finally {
        renderingImmediately = false;
    }
    compileAndRender(checked);
}

function compileAndRender(checked?: ScoreEditor) {
    window.clearTimeout(renderTimer);
    const startedAt = performance.now();
    try {
        const current = checked ?? compileDocument(editor.state);
        const { source: sourceText, compiled } = current;
        latest = current;
        preview.render(compiled);
        publishSemanticAst(editor, compiled.ast);
        visualEdit?.onCompiled(current);
        layoutStats.textContent = `布局 ${compiled.layout.hosts.length} 个对象 · `
            + `${compiled.layout.lineCount} 行 · ${compiled.layout.pages.length} 页 · `
            + `${compiled.layout.bounds.w.toFixed(0)} × ${compiled.layout.bounds.h.toFixed(0)}`;
        if (playback?.active && playbackSource !== sourceText) {
            ensurePlaybackPlan(current);
        } else updateDocumentStatus();
        // 非致命诊断靠标签徽标提示，不抢面板；只有从中断恢复时才切回预览
        if (fatal) {
            fatal = false;
            if (!playbackDiagnostics.some(item => item instanceof ErrorDiagnostic)) {
                workspace.showResult("preview");
            }
        }
    } catch (error) {
        showError(error);
    } finally {
        layoutTime.textContent = `用时 ${(performance.now() - startedAt).toFixed(1)} ms`;
        documents.rendered();
    }
}

/** 排版选项改变后立即重排 */
async function relayout() {
    try {
        if (staffNotation.checked) staffModule ??= await import("@jpfun/staff");
    } catch (error) {
        showError(error);
        return;
    }
    compileAndRender();
}

function scheduleRender() {
    // 每次编辑都重置防抖窗口，同时立即把“等待中”显示出来
    statusMessage.dataset.state = "pending";
    statusMessage.textContent = "等待排版";
    window.clearTimeout(renderTimer);
    renderTimer = window.setTimeout(compileAndRender, 180);
}

function normalizedExportPpi(): number {
    const value = exportPpiInput.valueAsNumber;
    const ppi = Number.isNaN(value)
        ? Number(exportPpiInput.defaultValue)
        : Math.min(Number(exportPpiInput.max), Math.max(Number(exportPpiInput.min), Math.round(value)));
    exportPpiInput.value = String(ppi);
    storeValue("jpfun-export-ppi", String(ppi));
    return ppi;
}

function isImageExportFormat(value: string | undefined): value is ImageExportFormat {
    return value === "png" || value === "jpeg" || value === "svg";
}

const storedExportPpi = readStoredValue("jpfun-export-ppi");
if (storedExportPpi !== null) exportPpiInput.value = storedExportPpi;
normalizedExportPpi();
exportPpiInput.addEventListener("change", normalizedExportPpi);
/** 先验证候选源码再提交；失败时保留当前文档和预览，成功后沿用正常编辑失效流程 */
function runSourceEdit(operation: PitchOperation | "reflow-lines", barsPerLine?: number) {
    if (editor.composing) return;
    const reflow = operation === "reflow-lines";
    const unchanged = reflow ? "换行无需修改" : "音高无需修改";
    const tab = workspace.getSourceTab();
    if (tab === "visual") {
        if (!visualEdit) return showStatusError("交互编辑加载中", "请稍后重试");
        const changed = reflow ? visualEdit.reflowLines(barsPerLine) : visualEdit.transformPitch(operation);
        if (!changed && statusMessage.dataset.state !== "error") {
            statusMessage.textContent = unchanged;
        } else if (changed && statusMessage.dataset.state === "ok") {
            // 音名互转时谱面可能完全相同
            if (operation === "to-absolute") statusMessage.textContent = "已转为绝对音高";
            if (operation === "to-relative") statusMessage.textContent = "已转为相对音高";
        }
        return;
    }
    const current = ensureCompiled();
    if (!current) return;
    const { source: original, compiled } = current;
    const useSelection = !reflow || tab === "source";
    const selected = useSelection ? editor.state.selection.ranges.filter(range => !range.empty) : [];
    const ranges = selected.length ? selected.map(({ from, to }) => ({ start: from, end: to })) : undefined;
    try {
        const change = reflow
            ? reflowLineBreaks(original, compiled, { ...compileOptions, barsPerLine, ranges, preserveCalls: true })
            : pitchChange(current, operation, ranges && { ranges });
        if (!commitCheckedEdits(original, change)) {
            updateDocumentStatus();
            statusMessage.textContent = unchanged;
            return;
        }
        if (useSelection) editor.focus();
    } catch (error) {
        if (reflow) return showStatusError("自动换行失败", error);
        renderFailure([...compiled.diagnostics, ...playbackDiagnostics], error, "音高变换失败");
        showStatusError(`音高变换失败：${String(error)}`, error);
        workspace.showResult("problems");
    }
}

for (const id of ["pitch", "lineBreak"]) {
    const menu = requiredElement<HTMLElement>(`#${id}Menu`);
    const close = createDropdown(requiredElement(`#${id}Button`), menu);
    for (const button of menu.querySelectorAll("button")) {
        button.addEventListener("click", () => {
            const { noteTransform, reflowLines } = button.dataset;
            close();
            if (noteTransform) runSourceEdit(noteTransform as PitchOperation);
            else if (reflowLines) runSourceEdit("reflow-lines", reflowLines === "auto" ? undefined : Number(reflowLines));
        });
    }
}

const closeExportMenu = createDropdown(exportButton, exportMenu);

for (const button of exportFormatButtons) {
    button.addEventListener("click", async () => {
        const format = button.dataset.exportFormat;
        if (format === "pdf") {
            closeExportMenu();
            window.print();
            return;
        }
        if (format !== "midi" && !isImageExportFormat(format)) return;

        if (format !== "midi" && !ensureCompiled()) {
            closeExportMenu(true);
            return;
        }

        exportButton.disabled = true;
        for (const item of exportFormatButtons) item.disabled = true;
        try {
            if (format === "midi") {
                const controller = playback ?? await loadPlayback();
                await controller.downloadMidi(() => (latest?.compiled ?? lowerScore(source())).lowering);
            } else await preview.download(format, normalizedExportPpi(), currentFileName());
            closeExportMenu(true);
        } catch (error) {
            showStatusError("导出失败", error);
        } finally {
            exportButton.disabled = false;
            for (const item of exportFormatButtons) item.disabled = false;
        }
    });
}

statusMessage.addEventListener("click", () => workspace.showResult("problems"));

window.addEventListener("keydown", event => {
    if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
    if (event.key.toLowerCase() !== "s") return;
    event.preventDefault();
    void documents.save();
});
window.addEventListener("pagehide", documents.flushDraft);
window.addEventListener("pagehide", event => {
    if (event.persisted) playback?.pause();
    else playback?.destroy();
});

requiredElement<HTMLButtonElement>("#runLayout").addEventListener("click", () => compileAndRender());
window.addEventListener("beforeprint", () => {
    if (ensureCompiled()) preview.preparePrint();
    else preview.clearPrint();
});
window.addEventListener("afterprint", preview.clearPrint);
// 字体加载前缓存的是回退字体宽度，需清缓存并重排；排版等待中或已失败时交给下次编译
document.fonts.addEventListener("loadingdone", event => {
    if (event.fontfaces.length === 0) return;
    textMeasurer.clearCache();
    if (latest) compileAndRender();
});

updateSourceSize();
compileAndRender();
if (staffNotation.checked) void relayout();
activateTab(workspace.getSourceTab());
