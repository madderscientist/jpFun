// prepack：许可证只在仓库根目录保存一份，打包前把包 files 里列出的许可证复制进包目录（副本已被 .gitignore 忽略）
import { copyFile, readFile } from "node:fs/promises";

const { files = [] } = JSON.parse(await readFile("package.json", "utf8"));
for (const name of files.filter(name => name.includes("LICENSE"))) {
    await copyFile(new URL(`../${name}`, import.meta.url), name);
}
