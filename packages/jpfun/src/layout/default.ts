import {
    functionAddonKey,
    primaryName,
    type ASTFunctionClass,
} from "../functions/ASTtypes.js";
import { defaultTextMeasurer } from "../render/text.js";
import type { TextMeasurer } from "../render/types.js";
import type {
    LayoutDecorationHandler,
    LayoutResources,
} from "./types.js";

/**
 * 从函数类声明创建可跨布局复用的排版资源
 *
 * 新增装饰函数只修改自己的类，不修改 layout 引擎
 */
export function createLayoutPrepareContext(
    functionClasses: Iterable<ASTFunctionClass>,
    options: {
        textMeasurer?: TextMeasurer;
    } = {},
): LayoutResources {
    const handlers = new Map<string, LayoutDecorationHandler>();
    const uniqueClasses = new Set(functionClasses);

    for (const functionClass of uniqueClasses) {
        const handler = functionClass.layoutDecorationHandler;
        const def = functionClass.def;
        if (handler && def) handlers.set(functionAddonKey(primaryName(def)), handler);
    }

    return {
        textMeasurer: options.textMeasurer ?? defaultTextMeasurer,
        decorationHandlers: handlers,
    };
}