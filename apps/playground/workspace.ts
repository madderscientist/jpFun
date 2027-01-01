import type { EditorView } from "@codemirror/view";
import { constrain, readStoredValue, requiredElement, storeValue } from "./platform.js";

type ViewMode = "editor" | "split" | "preview";
export type LeftTab = "source" | "playback" | "visual" | "settings";
type RightTab = "preview" | "problems";

export interface WorkspaceController {
    revealSource(): void;
    showResult(tab: RightTab): void;
    getSourceTab(): LeftTab;
}

function isViewMode(value: string | null | undefined): value is ViewMode {
    return value === "editor" || value === "split" || value === "preview";
}

function isLeftTab(value: string | null | undefined): value is LeftTab {
    return value === "source" || value === "playback" || value === "visual" || value === "settings";
}

function renderShortcuts(table: HTMLTableElement) {
    const mac = /Mac|iPhone|iPad|iPod/.test(navigator.platform);
    const mod = mac ? "⌘+" : "Ctrl+";
    const alt = mac ? "Option+" : "Alt+";
    const docKey = mod + ".";
    const row = (action: string, ...keys: string[]) =>
        `<tr><th scope="row">${action}</th><td>${keys.map(key => `<kbd>${key}</kbd>`).join(" / ")}</td></tr>`;

    requiredElement("#docKey").textContent = docKey;
    table.innerHTML = `
        <tbody>
            ${row("保存曲谱", mod + "S")}
            ${row("撤销 / 重做", mod + "Z", mac ? "⌘+Shift+Z" : "Ctrl+Y")}
            ${row("缩放预览", "Ctrl+滚轮")}
        </tbody>
        <tbody>
            <tr><th scope="rowgroup" colspan="2">源码编辑</th></tr>
            ${row("查看光标处的函数文档", docKey)}
            ${row("关闭文档或提示", "Esc")}
            ${row("触发补全", mac ? "Option+I" : "Ctrl+Space")}
            ${row("接受补全", "Tab")}
            ${row("跳转到标签定义", mod + "点击标签")}
            ${row("重命名标签", "F2")}
            ${row("立即编译", mod + "Enter")}
            ${row("切换自动折行", alt + "Z")}
            ${row("切换行注释", mod + "/")}
            ${row("查找和替换", mod + "F")}
            ${row("选中下一个匹配项", mod + "D")}
            ${row("上移 / 下移一行", alt + "↑", alt + "↓")}
        </tbody>
        <tbody>
            <tr><th scope="rowgroup" colspan="2">交互编辑</th></tr>
            ${row("音符 / 隐形占位", "1–7", "8")}
            ${row("节奏音 / 休止符", "9 或 X", "0 或 Z")}
            ${row("增时线 / 小节线", "-", "|")}
            ${row("切换减时线", "/")}
            ${row("切换附点", ".")}
            ${row("升号 / 降号 / 还原号", "#", "b", "n")}
            ${row("升八度 / 降八度", "↑", "↓")}
            ${row("左右移动，按住 Shift 扩选", "←", "→")}
            ${row("下一空位 / 上一空位", "Tab", "Shift+Tab")}
            ${row("移到选中项后，再按一次换行", "Enter")}
            ${row("删除或撤回选取", "Backspace", "Delete")}
            ${row("取消操作或选中上层", "Esc")}
        </tbody>`;
}

export function createWorkspaceController(
    editor: EditorView,
    options?: {
        onSourceTabReselect(): void;
        onSourceTabChanged?(tab: LeftTab): void;
    },
): WorkspaceController {
    const workspace = requiredElement<HTMLElement>("#workspace");
    const divider = requiredElement<HTMLElement>("#workspaceDivider");
    const editorPanel = requiredElement<HTMLElement>(".editor-panel");
    const editorHost = requiredElement<HTMLElement>("#sourceEditor");
    const sourcePane = requiredElement<HTMLElement>("#sourcePane");
    const playbackPane = requiredElement<HTMLElement>("#playbackPane");
    const visualPane = requiredElement<HTMLElement>("#visualPane");
    const settingsPane = requiredElement<HTMLElement>("#settingsPane");
    const shortcuts = requiredElement<HTMLTableElement>(".shortcuts");
    const previewPane = requiredElement<HTMLElement>("#previewPane");
    const problemsPane = requiredElement<HTMLElement>("#problemsPane");
    const previewTools = requiredElement<HTMLElement>("#previewTools");
    const sourceSize = requiredElement<HTMLElement>("#sourceSize");
    const collapseButton = requiredElement<HTMLButtonElement>("#panelCollapseButton");
    const viewButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-view]")];
    const leftTabs = [...document.querySelectorAll<HTMLButtonElement>("[data-left-tab]")];
    const rightTabs = [...document.querySelectorAll<HTMLButtonElement>("[data-right-tab]")];
    let activeLeftTab: LeftTab = "source";
    let panelCollapsed = false;

    function setPanelCollapsed(collapsed: boolean) {
        panelCollapsed = collapsed;
        workspace.dataset.panelCollapsed = String(collapsed);
        collapseButton.setAttribute("aria-expanded", String(!collapsed));
        collapseButton.textContent = collapsed ? "▴" : "▾";
        collapseButton.title = (collapsed ? "展开面板" : "折叠面板") + "，上下拖动调整高度";
        collapseButton.setAttribute("aria-label", collapseButton.title);
    }

    function setViewMode(mode: ViewMode) {
        workspace.dataset.view = mode;
        for (const button of viewButtons) button.setAttribute("aria-pressed", String(button.dataset.view === mode));
        storeValue("jpfun-view", mode);
    }

    function showSource(tab: LeftTab, notify = true) {
        if (panelCollapsed) setPanelCollapsed(false);
        const changed = activeLeftTab !== tab;
        activeLeftTab = tab;
        sourcePane.hidden = tab !== "source";
        playbackPane.hidden = tab !== "playback";
        visualPane.hidden = tab !== "visual";
        settingsPane.hidden = tab !== "settings";
        if (tab === "settings" && !shortcuts.rows.length) renderShortcuts(shortcuts);
        sourceSize.hidden = tab !== "source";
        for (const button of leftTabs) button.setAttribute("aria-selected", String(button.dataset.leftTab === tab));
        storeValue("jpfun-left-tab", tab);
        if (changed && notify) options?.onSourceTabChanged?.(tab);
    }

    function showResult(tab: RightTab) {
        previewPane.hidden = tab !== "preview";
        problemsPane.hidden = tab !== "problems";
        previewTools.hidden = tab !== "preview";
        for (const button of rightTabs) button.setAttribute("aria-selected", String(button.dataset.rightTab === tab));
    }

    function revealSource() {
        showSource("source");
        if (workspace.dataset.view === "preview") setViewMode("split");
    }

    function bindResize(handle: HTMLElement, axis: "width" | "height") {
        const vertical = axis === "height";
        const storageKey = "jpfun-editor-" + axis;
        const coordinate = vertical ? "clientY" : "clientX";
        const extent = () => vertical ? window.innerHeight : workspace.clientWidth;

        function resize(percent: number) {
            const value = constrain(percent, 25, 75);
            workspace.style.setProperty("--editor-" + axis, value + (vertical ? "dvh" : "%"));
            if (!vertical) divider.setAttribute("aria-valuenow", value.toFixed(0));
            else if (panelCollapsed) setPanelCollapsed(false);
            return value;
        }

        const stored = Number(readStoredValue(storageKey));
        if (Number.isFinite(stored) && stored > 0) resize(stored);

        handle.onpointerdown = event => {
            if (!event.isPrimary || event.button !== 0) return;
            const start = event[coordinate];
            const size = editorPanel.getBoundingClientRect()[axis];
            const total = extent();
            let value: number | undefined;
            handle.setPointerCapture(event.pointerId);
            handle.onpointermove = move => {
                if (move.pointerId !== event.pointerId) return;
                const delta = (move[coordinate] - start) * (vertical ? -1 : 1);
                if (value === undefined) {
                    if (Math.abs(delta) < 5 || vertical && panelCollapsed && delta < 0) return;
                    document.body.classList.add("resizing");
                }
                value = resize((size + delta) * 100 / total);
            };
            handle.onpointerup = up => {
                if (vertical && value === undefined && Math.hypot(up.clientX - event.clientX, up.clientY - event.clientY) < 5) {
                    setPanelCollapsed(!panelCollapsed);
                }
            };
            handle.onlostpointercapture = () => {
                handle.onpointermove = handle.onpointerup = handle.onlostpointercapture = null;
                document.body.classList.remove("resizing");
                if (value !== undefined) storeValue(storageKey, String(value));
            };
        };
        handle.onkeydown = event => {
            const [decrease, increase] = vertical ? ["ArrowDown", "ArrowUp"] : ["ArrowLeft", "ArrowRight"];
            if (event.key !== decrease && event.key !== increase) return;
            event.preventDefault();
            const current = editorPanel.getBoundingClientRect()[axis] * 100 / extent();
            storeValue(storageKey, String(resize(current + (event.key === increase ? 2 : -2))));
        };
    }

    bindResize(divider, "width");
    bindResize(collapseButton, "height");
    // 触摸拖完紧接着轻点时浏览器可能跳过 click，指针在抬起时处理，保留键盘激活
    collapseButton.onclick = event => {
        if (event.detail === 0) setPanelCollapsed(!panelCollapsed);
    };
    for (const button of viewButtons) {
        button.addEventListener("click", () => {
            if (isViewMode(button.dataset.view)) setViewMode(button.dataset.view);
        });
    }
    for (const button of leftTabs) {
        button.addEventListener("click", () => {
            const raw = button.dataset.leftTab;
            const tab: LeftTab = isLeftTab(raw) ? raw : "source";
            if (tab === "source" && button.getAttribute("aria-selected") === "true") {
                options?.onSourceTabReselect();
            } else {
                showSource(tab);
            }
        });
    }
    for (const button of rightTabs) {
        button.addEventListener("click", () => showResult(button.dataset.rightTab === "problems" ? "problems" : "preview"));
    }

    const storedView = readStoredValue("jpfun-view");
    if (isViewMode(storedView)) setViewMode(storedView);
    const storedLeftTab = readStoredValue("jpfun-left-tab");
    if (isLeftTab(storedLeftTab)) showSource(storedLeftTab, false);

    // 面板显隐、视图切换、拖分隔条都会改 editorHost 尺寸，重测量统一从这里走
    new ResizeObserver(() => editor.requestMeasure()).observe(editorHost);
    return { revealSource, showResult, getSourceTab: () => activeLeftTab };
}
