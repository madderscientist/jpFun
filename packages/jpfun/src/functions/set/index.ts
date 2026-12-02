import { ASTNodeBase, FunctionArgs, SourceSpan, ASTFunctionNode, ASTFunctionClass, paramType, primaryName, resolveArgType } from "../ASTtypes.js";
import { Diagnostic, WarningDiagnostic } from "../../diagnostic.js";
import { quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import { trimRange } from "../../parser/parse-utils/call-utils.js";
import { parseLength } from "../../parser/parse-utils/length-utils.js";
import { BOOL_RE, ParserContext } from "../../parser/parserContext.js";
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
- **自定义变量**：其余名字记下值的原文，如 \`@set(gap=2em, motif={1 2 3})\`。值只能是数字、长度、布尔、\`"文字"\`、\`{乐谱}\` 或已定义的 \`@名字\`，其他写法（如 \`#f00\`）须加引号。参数整段写 \`@gap\` 时读取，也能读系统选项和函数参数的当前值（如 \`@fontsize\`、\`@note.octave\`），类型必须与参数一致（如长度参数只接受 \`2em\` 这样的长度）；值为 \`{…}\` 的可写 \`@motif()\` 在调用处展开为乐谱，其他变量不能调用。名字不能与内置函数相同

设置从当前位置起生效，限于当前作用域及其子作用域；离开内容块后恢复外层设置。它按源码作用域解析，与演奏时间无关。`,
        allowExtraArgs: true,
        args: []
    };

    /** 值的类型由目标参数决定：`函数名.参数名` 查该函数的声明，无点号的是内置变量或自定义变量（无类型） */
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

    args: FunctionArgs = new Map();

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
            let v;
            if (type === undefined) {
                // 自定义变量的类型由写法决定，`@名字` 复制已有的值；内容只存原文区间，每次 `@名字()` 时在调用处重新解析
                const r = trimRange(ctx.source, arg.valueSpan.start, arg.valueSpan.end);
                const text = ctx.source.slice(r.start, r.end);
                const t = text[0] === "{" ? "content" : text[0] === '"' ? "string" : BOOL_RE.test(text) ? "boolean"
                    : text && Number.isFinite(Number(text)) ? "number" : parseLength(text) instanceof Diagnostic ? undefined : "length";
                v = text[0] === "@" ? ctx.getVariable(text.slice(1)) : t === "content" ? r : t && ctx.parseArgWithType(r, t);
            } else v = ctx.parseArgWithType(arg.valueSpan, type, sourceSpan.start);   // 按目标参数的声明类型固化
            if (v == null) {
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
                : value && typeof value === "object" && "start" in value && "end" in value ? source.slice(value.start as number, value.end as number) // 内容变量的原文区间
                : value;
            return `${key}=${text}`;
        }).join(", ")})`;
    }
}

export const SetNode: ASTFunctionClass = SetFunction;