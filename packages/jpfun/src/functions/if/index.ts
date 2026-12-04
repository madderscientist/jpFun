import type { ValueFunction } from "../ASTtypes.js";
import { Diagnostic } from "../../diagnostic.js";
import { evalExpr } from "../../parser/evalExpr.js";

export const IfFunction: ValueFunction = {
    def: {
        name: ["if"],
        description: "条件分支，只对命中的一支求值",
        details: `\
~~~jpfun
@set(chorus = true)
@if(@chorus, {5 5 6}, {3 2 1})
@text(@if(@chorus, "副歌", "主歌"))
~~~
写作 \`@if(条件, 是, 否)\`，只接受位置参数，三个都必须写。条件须是布尔值；两支都是表达式，只对命中的一支求值，结果就是 \`@if\` 的值。
- 在乐谱中，得到的乐谱就地展开；某一支不需要输出时写 \`{}\`。分支可以是 \`{…}\`、\`@motif\`，也可以是 \`@note(1)\`、\`@motif()\` 这样的调用
- 在参数中，得到的值原样使用

与 \`@fn\` 配合可以写递归，见教程“自定义函数与条件”。`,
        allowExtraArgs: false,
        args: [
            { type: "boolean", default: null, description: "条件" },
            { type: "any", default: null, description: "条件为真时的值" },
            { type: "any", default: null, description: "条件为假时的值" },
        ],
    },

    evaluate(ctx, { name, args, span }) {
        for (const [i, arg] of args.entries()) {
            if (arg.nameSpan) ctx.diagnostics.push(Diagnostic.warning.UnknownArg(name, ctx.source.slice(arg.nameSpan.start, arg.nameSpan.end), arg.span));
            else if (i > 2) ctx.diagnostics.push(Diagnostic.warning.TooManyPosArgs(name, 3, i + 1, arg.valueSpan));
        }
        // 命名参数只能在位置参数之后，过滤后仍按位置对应；三个都必填，空参数（如 `@if(c, , {1})`）也算缺少
        const [cond, then, otherwise] = args.filter(arg => !arg.nameSpan).map(arg => arg.valueSpan);
        const value = cond && ctx.parseArgWithType(cond, "boolean", undefined, true);
        if (value == null) throw Diagnostic.error.MissingArg(name, 0, span);
        const missing = [then, otherwise].findIndex(branch => !branch || branch.start === branch.end);
        if (missing >= 0) throw Diagnostic.error.MissingArg(name, missing + 1, span);
        return evalExpr(ctx, value ? then : otherwise);
    },
};
