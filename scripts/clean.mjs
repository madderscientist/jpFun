import { rm } from "node:fs/promises";

// 包目录里的许可证是 prepack 从根目录复制的副本
const packageOutputs = ["dist", "tsconfig.tsbuildinfo", "LICENSE", "Bravura-LICENSE.txt"];

await Promise.all([
    "dist",
    ...["jpfun", "staff", "convert", "editor-tools"].flatMap(name => packageOutputs.map(path => `packages/${name}/${path}`)),
    "apps/playground/dist",
    "apps/docs/dist",
].map(path => rm(path, { recursive: true, force: true })));
