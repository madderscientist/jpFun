import type { BuiltinFunction } from "../ASTtypes.js";
import { Diagnostic } from "../../diagnostic.js";
import { evalArg, evalExpr, warnExtraArg } from "../../parser/evalExpr.js";

export const IfFunction: BuiltinFunction = {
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
与 \`@fun\` 配合可以写递归。`,
        args: [
            { type: "boolean", default: null, description: "条件" },
            { type: "any", default: null, description: "条件为真时的值" },
            { type: "any", default: null, description: "条件为假时的值" },
        ],
    },

    evaluate(ctx, { info, args }) {
        // 只取前三个位置参数，保留空位。分支等到条件确定后再求值
        const positional = [];
        for (let i = 0; i < args.length; i++) {
            if (i < 3 && !args[i].info.name) positional.push(args[i].expr);
            else i = warnExtraArg(ctx, info, i);
        }
        const [cond, then, otherwise] = positional;
        if (!cond) throw Diagnostic.error.MissingArg(info.name, 0, info.span);
        const value = evalArg(ctx, cond, "boolean", true);
        if (!then || !otherwise) throw Diagnostic.error.MissingArg(info.name, then ? 2 : 1, info.span);
        return evalExpr(ctx, value ? then : otherwise);
    },
};
