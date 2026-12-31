import { copyFile, mkdir } from "node:fs/promises";

const output = new URL("./dist/", import.meta.url);
await mkdir(output, { recursive: true });
await Promise.all([
  copyFile(new URL("../../packages/cloud/dist/service.mjs", import.meta.url), new URL("service.mjs", output)),
  ...["package.json", "package-lock.json"].map(name =>
    copyFile(new URL(`./service-runtime/${name}`, import.meta.url), new URL(name, output))),
]);
