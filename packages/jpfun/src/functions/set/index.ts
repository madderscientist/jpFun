import { ASTNodeBase, FunctionArgs, SourceSpan, ASTFunctionNode, ASTFunctionClass, paramType, paramValue, primaryName, resolveArgType } from "../ASTtypes.js";
import { WarningDiagnostic } from "../../diagnostic.js";
import { quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import { ParserContext } from "../../parser/parserContext.js";
import type { CallArgumentInfo } from "../../parser/grammarType.js";

class SetFunction extends ASTFunctionNode {
    static override def = {
        name: ["set"],
        description: "设置局部默认值",
        details: `\
~~~jpfun
@set(fontsize=20, strict=true)
{ @set(note.octave=5, note.color=#f00) C D E }
~~~
接受命名参数，可一次设置多项：
- **系统选项**：如 \`fontsize=20\` 将字号设为 20px，\`strict=true\` 开启严格模式
- **函数默认参数**：按 \`函数主名.参数名=值\` 书写，例如 \`note.octave=5\`、\`note.color=#f00\`；显式传参优先
- **自定义变量**：其余名字定义变量，如 \`@set(gap=2em, motif={1 2 3})\`。值的写法决定类型：数字、长度、布尔、\`"文字"\`、\`{乐谱}\`，或已定义的 \`@名字\`（复制它当时的值）；其他写法（如 \`#f00\`）须加引号。参数整段写 \`@gap\` 时读取，也能读系统选项和函数参数的当前值（如 \`@fontsize\`、\`@note.octave\`），类型必须与参数一致，不做转换。\`{…}\` 变量用 \`@motif()\` 或整段传给内容参数展开，每次都在展开处重新解析；其他变量不能调用。名字不能与内置函数（含别名）相同

设置从当前位置起生效，限于当前作用域及其子作用域；离开内容块后恢复外层设置。它按源码作用域解析，与演奏时间无关。`,
        allowExtraArgs: true,
        args: []
    };

    /** 值的类型由目标参数决定：`函数名.参数名` 查该函数的声明，无点号的是系统变量；自定义变量返回 undefined，按写法推断 */
    private static resolveTarget(ctx: ParserContext, key: string, nameSpan: SourceSpan): [string, paramType | undefined] | null {
        const dot = key.lastIndexOf(".");
        if (dot < 0 && ctx.functions.has(key)) {
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_SET_FUNCTION_NAME",
                "@set 的名字 [{key}] 与内置函数同名，请换个名字；将被忽略",
                nameSpan,
                { key },
            )); return null;
        }
        if (dot < 0) return [key, Object.hasOwn(ParserContext.systemVariables, key) ? ParserContext.systemVariables[key].type : undefined];

        const argName = key.slice(dot + 1);
        const def = ctx.functions.get(key.slice(0, dot))?.prototype.def;
        const type = def && resolveArgType(def, argName, -1);
        if (!def || !type) {
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_SET_UNKNOWN_TARGET",
                "@set 的参数 [{key}] 没有对应的函数或其参数，将被忽略",
                nameSpan,
                { key },
            )); return null;
        }
        if (type === "content" || type === "label") {
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_SET_INVALID_VALUE_TYPE",
                "@set 的参数 [{key}] 内容和标签不能作为默认值，将被忽略",
                nameSpan,
                { key },
            )); return null;
        }
        // 别名统一成主名，否则 getArgValue 按主名查不到
        return [`${primaryName(def)}.${argName}`.toLowerCase(), type];
    }

    /** 内容变量的值是未展开的原文区间 */
    args = new Map<string, paramValue | SourceSpan>();

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        for (const [key, value] of args) {
            const arg = value as CallArgumentInfo;
            if (typeof key !== "string") {
                ctx.diagnostics.push(new WarningDiagnostic(
                    "W_SET_POSITIONAL_ARG",
                    "函数 @set 不接收位置参数, 位置参数[{key}]将被忽略",
                    arg.span,
                    { key },
                )); continue;
            }
            const target = SetFunction.resolveTarget(ctx, key.toLowerCase(), arg.nameSpan ?? arg.span);
            if (target === null) continue;
            const [k, type] = target;
            const v = ctx.parseArgWithType(arg.valueSpan, type);
            if (v === null) {
                ctx.diagnostics.push(new WarningDiagnostic(
                    "W_SET_INVALID_VALUE",
                    type ? "函数 @set 的参数值解析失败, 参数[{key}]将被忽略"
                        : '自定义变量[{key}]的值须为数字、长度、布尔、"文字"、{内容}或已定义的 @名字，文字请加引号；将被忽略',
                    arg.valueSpan,
                    { key },
                )); continue;
            }
            ctx.setVariable(k, v);
            this.args.set(k, v);
        }
    }

    override toString(source: string) {
        return `@set(${Array.from(this.args, ([key, value]) => {
            const text = typeof value === "string" ? quoteSourceString(value)
                : value && typeof value === "object" && "unit" in value ? `${value.value}${value.unit}`
                : value && typeof value === "object" && "end" in value ? source.slice(value.start, value.end)
                : value;
            return `${key}=${text}`;
        }).join(", ")})`;
    }
}

export const SetNode: ASTFunctionClass = SetFunction;