import {
    CanvasTextMeasurer,
    Diagnostic,
    ErrorDiagnostic,
    compilePlayback,
    compileScore,
    lowerScore,
    transformNotes,
    type CompileScoreResult,
    type NotationFactory,
    type NoteTransform,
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
import { applySourceEdits, createSourceEditor, redoSourceEdit, revealSourcePosition, undoSourceEdit } from "./editor.js";
import { publishSemanticAst } from "./jpfun-language.js";
import { createDropdown, readStoredValue, requiredElement, storeValue } from "./platform.js";
import {
    createPreviewController,
    type ImageExportFormat,
    type PreviewController,
} from "./preview.js";
import { initializeTheme } from "./theme.js";
import { createWorkspaceController } from "./workspace.js";
import { createPlaybackController, type PlaybackController } from "./playback.js";
import { createVisualEditController, type VisualEditController } from "./visual-edit.js";
import { applySourceEditsToText, reflowLineBreaks } from "@jpfun/editor-tools/edit";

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
let latestCompiled: CompileScoreResult | null = null;
let latestCompiledSource: string | null = null;
let playbackSource: string | null = null;
let scoreDiagnostics: Diagnostic[] = [];
let playbackDiagnostics: Diagnostic[] = [];
// 排版必须按最终绘制的字体测量，否则字形宽度会与盒子对不上
const textMeasurer = new CanvasTextMeasurer(document.createElement("canvas").getContext("2d")!);
const equalMeasure = requiredElement<HTMLInputElement>("#equalMeasure");
const jianpuNotation = requiredElement<HTMLInputElement>("#jianpuNotation");
const staffNotation = requiredElement<HTMLInputElement>("#staffNotation");
// 五线谱画法带着字形，勾选后才加载，加载完成前按简谱排版
let staffModule: typeof import("@jpfun/staff") | undefined;
const compileOptions = {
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
    onCompile: compileAndRender,
    onDocChanged(changes) {
        documents.sourceChanged();
        preview.invalidateNavigation();
        latestCompiled = null;
        latestCompiledSource = null;
        playbackSource = null;
        scoreDiagnostics = [];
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
        statusMessage.dataset.state = "error";
        statusMessage.textContent = `${action}失败`;
        statusMessage.title = formatError(error);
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
    statusMessage.dataset.state = "error";
    statusMessage.textContent = "文件已拒绝";
    statusMessage.title = reason;
}, { capture: true });
const workspace = createWorkspaceController(editor, {
    onSourceTabReselect() {
        void documents.open();
    },
    onSourceTabChanged(tab) {
        playback?.setActive(tab === "playback");
        visualEdit?.setActive(tab === "visual");
    },
});
preview = createPreviewController({
    onError: showError,
    onNavigateSource(range, select) {
        if (workspace.getSourceTab() !== "source") return;
        revealSourcePosition(editor, range, select);
    },
    onSeekPlayback(scoreTime) {
        playback?.seekScoreTime(scoreTime);
    },
    isPlaybackActive() {
        return workspace.getSourceTab() === "playback";
    },
    isVisualEditActive() {
        return workspace.getSourceTab() === "visual";
    },
    onVisualClick(navigation, x, y, tolerance) {
        visualEdit?.handlePreviewClick(navigation, x, y, tolerance);
    },
});
const diagnostics = createDiagnosticsController({
    editor,
    showSource: workspace.revealSource,
});
playback = createPlaybackController({
    requestPlan: ensurePlaybackPlan,
    showDiagnostics() {
        workspace.showResult("problems");
    },
    getFileName: currentFileName,
    onScorePosition(scoreTime) {
        preview.showPlaybackPosition(scoreTime);
    },
});
visualEdit = createVisualEditController({
    getSource: source,
    getCompiled: () => latestCompiled,
    ensureCompiled,
    compileOptions,
    applyEdits: commitCheckedEdits,
    onUndo: () => writeAndRender(() => undoSourceEdit(editor)),
    onRedo: () => writeAndRender(() => redoSourceEdit(editor)),
    onHighlightsChanged(highlights, reveal) {
        preview.showVisualHighlights(highlights, reveal);
    },
    onRevealInSource(span) {
        workspace.revealSource();
        revealSourcePosition(editor, { from: span.start, to: span.end }, true);
    },
    onStatusError(message, detail = "") {
        statusMessage.dataset.state = "error";
        statusMessage.textContent = message;
        statusMessage.title = detail;
    },
});
if (workspace.getSourceTab() === "visual") {
    visualEdit.setActive(true);
}

function source(): string {
    return editor.state.doc.toString();
}

function currentFileName(): string {
    return sourceName.textContent || "score.jpfun";
}

function updateSourceSize() {
    sourceSize.textContent = `${editor.state.doc.length} 字符`;
}

/** Diagnostic 与 Error 的 toString 都是「代码或类名: 消息」 */
function formatError(error: unknown): string {
    return String(error);
}

/** 带 span 的诊断走正常列表才能点击跳转，其余错误作为带标签的首行显示 */
function renderFailure(base: readonly Diagnostic[], error: unknown, label: string) {
    if (error instanceof Diagnostic) diagnostics.render(base.includes(error) ? base : [...base, error]);
    else diagnostics.render(base, { label, message: formatError(error) });
}

function showError(error: unknown) {
    fatal = true;
    const text = formatError(error);
    latestCompiled = null;
    latestCompiledSource = null;
    playbackSource = null;
    playbackDiagnostics = [];
    playback?.setError("请先修复排版错误");
    preview.showError(text);
    publishSemanticAst(editor, null);
    renderFailure(error instanceof Diagnostic ? error.diagnostics : [], error, "排版中断");
    statusMessage.dataset.state = "error";
    statusMessage.textContent = "排版失败";
    layoutStats.textContent = "布局 0 个对象";
    workspace.showResult("problems");
}

function renderCombinedDiagnostics() {
    const combined = [...scoreDiagnostics, ...playbackDiagnostics];
    diagnostics.render(combined);
    return combined;
}

function updateDocumentStatus() {
    const combined = renderCombinedDiagnostics();
    const playbackFailed = playbackDiagnostics.some(item => item instanceof ErrorDiagnostic);
    statusMessage.dataset.state = playbackFailed ? "error" : combined.length === 0 ? "ok" : "warning";
    statusMessage.textContent = combined.length === 0 ? "排版完成" : `${combined.length} 条诊断`;
    statusMessage.title = "";
}

function compilePlaybackPlan(compiled: CompileScoreResult, sourceText: string) {
    playbackSource = sourceText;
    playbackDiagnostics = [];
    try {
        const plan = compilePlayback(compiled.lowering);
        playbackDiagnostics = [...plan.diagnostics];
        playback?.setPlan(plan);
        updateDocumentStatus();
        return true;
    } catch (error) {
        const hasDiagnostic = error instanceof Diagnostic;
        if (hasDiagnostic) playbackDiagnostics = [...error.diagnostics];
        playback?.setError(`播放编译失败：${formatError(error)}`, hasDiagnostic);
        updateDocumentStatus();
        return false;
    }
}

function ensurePlaybackPlan() {
    if (!ensureCompiled()) return false;
    const sourceText = source();
    if (!latestCompiled) return false;
    if (playbackSource !== sourceText) return compilePlaybackPlan(latestCompiled, sourceText);
    return playback?.hasPlan ?? false;
}

function ensureCompiled(): boolean {
    window.clearTimeout(renderTimer);
    return (latestCompiled !== null && latestCompiledSource === source()) || compileAndRender();
}

/** 先编译候选源码拦截错误，再写入编辑器，并直接复用这次编译结果渲染 */
function commitCheckedEdits(original: string, edits: readonly SourceEdit[], precompiled?: CompileScoreResult): boolean {
    const candidate = applySourceEditsToText(original, edits);
    const compiled = precompiled ?? compileScore(candidate, compileOptions);
    const error = compiled.diagnostics.find(item => item instanceof ErrorDiagnostic);
    if (error) throw error;
    return writeAndRender(() => applySourceEdits(editor, original, edits), { source: candidate, compiled });
}

/** 同步写入编辑器后立即重编译；诊断与状态栏由 compileAndRender 统一刷新，无需先清空再排队防抖渲染 */
function writeAndRender(write: () => boolean, checked?: { source: string; compiled: CompileScoreResult }): boolean {
    renderingImmediately = true;
    let written: boolean;
    try {
        written = write();
    } finally {
        renderingImmediately = false;
    }
    if (!written) return false;
    window.clearTimeout(renderTimer);
    compileAndRender(checked);
    return true;
}

function compileAndRender(checked?: { source: string; compiled: CompileScoreResult }): boolean {
    const startedAt = performance.now();
    const sourceText = source();
    try {
        const compiled = checked?.source === sourceText ? checked.compiled : compileScore(sourceText, compileOptions);
        latestCompiled = compiled;
        latestCompiledSource = sourceText;
        scoreDiagnostics = [...compiled.diagnostics];
        if (playbackSource !== sourceText) {
            playbackDiagnostics = [];
        }
        preview.render(compiled);
        publishSemanticAst(editor, compiled.ast);
        visualEdit?.onCompiled(sourceText, compiled);
        layoutStats.textContent = `布局 ${compiled.layout.hosts.length} 个对象 · `
            + `${compiled.layout.lineCount} 行 · ${compiled.layout.pages.length} 页 · `
            + `${compiled.layout.bounds.w.toFixed(0)} × ${compiled.layout.bounds.h.toFixed(0)}`;
        if (playback?.active && playbackSource !== sourceText) {
            compilePlaybackPlan(compiled, sourceText);
        } else updateDocumentStatus();
        // 非致命诊断靠标签徽标提示，不抢面板；只有从中断恢复时才切回预览
        if (fatal) {
            fatal = false;
            if (!playbackDiagnostics.some(item => item instanceof ErrorDiagnostic)) {
                workspace.showResult("preview");
            }
        }
        return true;
    } catch (error) {
        showError(error);
        return false;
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
    window.clearTimeout(renderTimer);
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
function runNoteTransform(operation: NoteTransform) {
    if (editor.composing) return;
    const ranges = editor.state.selection.ranges.filter(range => !range.empty)
        .map(range => ({ start: range.from, end: range.to }));
    const original = source();
    if (!ensureCompiled()) return;
    if (!latestCompiled) return;
    try {
        const edits = transformNotes(original, latestCompiled.lowering, operation, ranges.length ? ranges : undefined,
            candidate => lowerScore(candidate).lowering);
        if (!edits.length) {
            updateDocumentStatus();
            statusMessage.textContent = "音高无需修改";
            return;
        }
        // 提交成功会经 compileAndRender 刷新诊断与状态；未提交时才需手动清掉上次变换失败的提示
        if (!commitCheckedEdits(original, edits)) updateDocumentStatus();
        editor.focus();
    } catch (error) {
        const detail = formatError(error);
        renderFailure([...scoreDiagnostics, ...playbackDiagnostics], error, "音高变换失败");
        statusMessage.dataset.state = "error";
        statusMessage.textContent = `音高变换失败：${detail}`;
        statusMessage.title = detail;
        workspace.showResult("problems");
    }
}

const pitchMenu = requiredElement<HTMLElement>("#pitchMenu");
const closePitchMenu = createDropdown(requiredElement<HTMLButtonElement>("#pitchButton"), pitchMenu);
for (const button of pitchMenu.querySelectorAll<HTMLButtonElement>("[data-note-transform]")) {
    button.addEventListener("click", () => {
        closePitchMenu();
        runNoteTransform(button.dataset.noteTransform as NoteTransform);
    });
}

function runLineBreakReflow(barsPerLine?: number) {
    if (editor.composing) return;
    const activeTab = workspace.getSourceTab();
    if (activeTab === "visual") {
        if (!visualEdit?.reflowLines(barsPerLine)) {
            if (statusMessage.dataset.state !== "error") statusMessage.textContent = "换行无需修改";
        }
        return;
    }
    const ranges = activeTab === "source"
        ? editor.state.selection.ranges.filter(range => !range.empty).map(range => ({ start: range.from, end: range.to }))
        : [];
    const original = source();
    if (!ensureCompiled()) return;
    if (!latestCompiled) return;
    try {
        const edits = reflowLineBreaks(original, latestCompiled, {
            ...compileOptions,
            barsPerLine,
            ranges: ranges.length ? ranges : undefined,
        });
        if (!edits.length) {
            updateDocumentStatus();
            statusMessage.textContent = "换行无需修改";
            return;
        }
        // 提交成功会经 compileAndRender 刷新状态；未提交时才需手动清掉上次换行失败的提示
        if (!commitCheckedEdits(original, edits)) updateDocumentStatus();
        if (activeTab === "source") editor.focus();
    } catch (error) {
        statusMessage.dataset.state = "error";
        statusMessage.textContent = "自动换行失败";
        statusMessage.title = formatError(error);
    }
}

const lineBreakMenu = requiredElement<HTMLElement>("#lineBreakMenu");
const closeLineBreakMenu = createDropdown(requiredElement<HTMLButtonElement>("#lineBreakButton"), lineBreakMenu);
for (const button of lineBreakMenu.querySelectorAll<HTMLButtonElement>("[data-reflow-lines]")) {
    button.addEventListener("click", () => {
        closeLineBreakMenu();
        const raw = button.dataset.reflowLines;
        runLineBreakReflow(raw === "auto" ? undefined : Number(raw));
    });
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
            if (format === "midi") await playback?.downloadMidi(() =>
                compilePlayback((latestCompiled ?? lowerScore(source())).lowering));
            else await preview.download(format, normalizedExportPpi(), currentFileName());
            closeExportMenu(true);
        } catch (error) {
            statusMessage.dataset.state = "error";
            statusMessage.textContent = "导出失败";
            statusMessage.title = formatError(error);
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
    if (latestCompiled) compileAndRender();
});

updateSourceSize();
compileAndRender();
if (staffNotation.checked) void relayout();
playback.setActive(workspace.getSourceTab() === "playback");