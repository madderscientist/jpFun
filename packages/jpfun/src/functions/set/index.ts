import { ASTNodeBase, BuiltinFunction, FunctionArgs, SourceSpan, ASTFunctionNode, ASTFunctionClass, paramType, primaryName, resolveSetting, Value } from "../ASTtypes.js";
import { WarningDiagnostic } from "../../diagnostic.js";
import { quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import { formatLength } from "../../parser/parse-utils/length-utils.js";
import { ParserContext } from "../../parser/parserContext.js";
import { IDENT_RE, isContentValue } from "../../parser/evalExpr.js";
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
- **自定义变量**：其余名字定义变量，如 \`@set(gap=2em, motif={1 2 3}, n=@gap / 1em)\`。值是表达式，结果决定类型：数字、长度、布尔、\`"文字"\`、\`{乐谱}\`、函数；\`@名字\` 复制它当时的值（内置函数也能作值传递，如 \`@set(f=@note)\`）；文字须加引号（如 \`"#f00"\`）。参数中写 \`@gap\` 读取，也能读系统选项和函数参数的当前值（如 \`@fontsize\`、\`@note.octave\`），类型必须与参数一致，不做转换。\`{…}\` 变量用 \`@motif()\` 展开，组合写 \`{@a() @b()}\`，每次都在展开处重新解析；表达式中调用内置节点函数（如 \`@note(1)\`）得到的也是乐谱；\`@fn(…)\` 定义的函数用 \`@f(…)\` 调用；其他变量不能调用。名字须是字母、数字和下划线（不以数字开头），不能与内置函数（含别名）相同
- **表达式**：参数不是该类型的字面量时按表达式求值，支持 \`+ - * /\`、比较、\`&& || !\` 和括号，如 \`@set(note.octave=@note.octave + 1)\`、\`@text("第" + @n + "段")\`

设置从当前位置起生效，限于当前作用域及其子作用域；离开内容块后恢复外层设置。它按源码作用域解析，与演奏时间无关。`,
        extraArgs: "raw" as const,
        args: []
    };

    /** 值的类型由目标参数决定：`函数名.参数名` 查该函数的声明，无点号的是系统变量；自定义变量为 any，按表达式求值 */
    private static resolveTarget(ctx: ParserContext, key: string, nameSpan: SourceSpan): [string, Exclude<paramType, "raw">] | null {
        const dot = key.lastIndexOf(".");
        if (dot < 0 && ctx.functions.has(key)) {
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_SET_FUNCTION_NAME",
                "@set 的名字 [{key}] 与内置函数同名，请换个名字；将被忽略",
                nameSpan,
                { key },
            )); return null;
        }
        if (dot < 0) {
            if (Object.hasOwn(ParserContext.systemVariables, key)) return [key, ParserContext.systemVariables[key].type];
            // 表达式按词读名字，@my-var 是减法，这样的名字绑定了也读不出来
            if (IDENT_RE.test(key)) return [key, "any"];
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_SET_INVALID_NAME",
                "自定义变量名 [{key}] 须以字母或下划线开头，只含字母、数字和下划线；将被忽略",
                nameSpan,
                { key },
            )); return null;
        }

        const setting = resolveSetting(ctx.functions, key);
        if (setting) return [setting[0], setting[1].type as Exclude<paramType, "raw">];
        ctx.diagnostics.push(new WarningDiagnostic(
            "W_SET_UNKNOWN_TARGET",
            "@set 的参数 [{key}] 没有对应的函数参数（内容和标签参数不能设默认值），将被忽略",
            nameSpan,
            { key },
        )); return null;
    }

    /** 内容变量的值是未展开的内容值，同时保留右侧原文区间供不可等价重建时回退 */
    args = new Map<string, { value: Value; span: SourceSpan }>();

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
            if (arg.valueSpan.start >= arg.valueSpan.end) {
                ctx.diagnostics.push(new WarningDiagnostic(
                    "W_SET_INVALID_VALUE",
                    "函数 @set 的参数值解析失败, 参数[{key}]将被忽略",
                    arg.valueSpan,
                    { key },
                ));
                continue;
            }
            const v = ctx.parseArgWithType(arg.valueSpan, type) as Value | null;   // resolveTarget 已排除内容、标签与 raw，得到的不是节点
            if (v === null) continue;
            ctx.setVariable(k, v);
            this.args.set(k, { value: v, span: arg.valueSpan });
        }
    }

    override toString(source: string) {
        return `@set(${Array.from(this.args, ([key, { value, span }]) => {
            const raw = () => source.slice(span.start, span.end);
            const text = typeof value === "string" ? quoteSourceString(value)
                : typeof value === "function" || (typeof value === "object" && "evaluate" in value)
                    ? (value as BuiltinFunction).def ? `@${primaryName((value as BuiltinFunction).def!)}`
                    : value.span ? source.slice(value.span.start, value.span.end) : raw()
                : isContentValue(value) ? value.params ? raw() : `{${source.slice(value.start, value.end)}}`
                : typeof value !== "object" ? value
                : formatLength(value);
            return `${key}=${text}`;
        }).join(", ")})`;
    }
}

export const SetNode: ASTFunctionClass = SetFunction;