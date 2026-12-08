#!/usr/bin/env bun
import { startTui } from "./main.tsx";

await startTui(process.argv.slice(2), process.env);
