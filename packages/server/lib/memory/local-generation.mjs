import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export async function memoryComponentsDirectory(memoryHome) {
  if (process.env.AGENTROAM_MEMORY_COMPONENTS) return process.env.AGENTROAM_MEMORY_COMPONENTS;
  const pointer = await readFile(join(memoryHome, "memory-components-location.json"), "utf8")
    .then(JSON.parse).catch(() => null);
  return typeof pointer?.directory === "string" && isAbsolute(pointer.directory)
    ? pointer.directory : join(memoryHome, "memory-components");
}

export async function wikiLocalModelFiles() {
  const directory = join(homedir(), ".cache", "qmd", "models");
  const files = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return {
    embedding: files.filter(file => file.isFile() && /(?:embed|(?:^|[-_])bge[-_]|(?:^|[-_])e5[-_]).*\.gguf$/i.test(file.name)
      && !/rerank/i.test(file.name)).map(file => join(directory, file.name)),
    rerank: files.filter(file => file.isFile() && /rerank.*\.gguf$/i.test(file.name)).map(file => join(directory, file.name)),
    expansion: files.filter(file => file.isFile() && /query[-_]expansion.*\.gguf$/i.test(file.name)).map(file => join(directory, file.name)),
  };
}

export async function inspectLocalMemoryModel(input, componentsDir, purpose = "generate") {
  if (typeof input !== "string" || !isAbsolute(input.trim()) || !/\.gguf$/i.test(input.trim())) {
    throw new Error("请填写网关上本地 GGUF 模型的绝对路径");
  }
  const path = await realpath(input.trim()).catch(() => null);
  const info = path ? await stat(path).catch(() => null) : null;
  if (!path || !info?.isFile()) throw new Error("找不到 GGUF 模型文件");
  let runtime;
  for (const folder of ["embedding", "openviking"]) {
    try {
      const require = createRequire(join(componentsDir, folder, "component.json"));
      const moduleUrl = pathToFileURL(require.resolve("node-llama-cpp")).href;
      runtime = await import(/* webpackIgnore: true */ moduleUrl);
      break;
    } catch { /* Try the component layout used by older packs. */ }
  }
  if (!runtime) throw new Error("当前网关缺少本地模型推理组件");
  const file = await runtime.readGgufFileInfo(path, { sourceType: "filesystem", logWarnings: false })
    .catch(() => null);
  if (!file) throw new Error("无法读取 GGUF 模型");
  const metadata = file.metadata;
  const architecture = metadata.general?.architecture;
  const pooling = metadata[architecture]?.pooling_type;
  const insights = await runtime.GgufInsights.from(file);
  if (purpose === "embedding") {
    const architectureMetadata = metadata[architecture];
    const dimension = architectureMetadata?.embedding_length;
    if (insights.supportsRanking || !(pooling > 0 || !insights.hasDecoder || /embed/i.test(architecture ?? ""))
      || !Number.isSafeInteger(dimension) || dimension <= 0) {
      throw new Error("请选择支持向量检索的 GGUF 模型");
    }
    const revision = createHash("sha256").update(JSON.stringify([path, info.size, info.mtimeMs, info.ctimeMs])).digest("hex");
    return { path, runtime, dimension, revision };
  }
  if (purpose === "rerank" && !insights.supportsRanking) throw new Error("请选择支持重排的 GGUF 模型");
  if (purpose !== "rerank" && (!insights.hasDecoder || insights.supportsRanking || pooling > 0 || /embed|rerank/i.test(architecture ?? ""))) {
    throw new Error("请选择能生成文本的 GGUF 模型。向量和重排模型不能用于提取");
  }
  return { path, runtime };
}

function lazyLlamaModel({ path, runtime }) {
  let loaded;
  return () => loaded ??= runtime.getLlama({ build: "never", logLevel: "error" }).then(async llama => ({
    llama, model: await llama.loadModel({ modelPath: path }),
  })).catch(error => { loaded = undefined; throw error; });
}

export function localMemoryCompletion(config) {
  const load = lazyLlamaModel(config);
  return async ({ messages, signal }) => {
    const { model } = await load();
    signal.throwIfAborted();
    const context = await model.createContext({ contextSize: { min: 2048, max: 8192 }, sequences: 1 });
    try {
      const instructions = messages.filter(message => message.role === "system").map(message => message.content).join("\n\n");
      const text = messages.filter(message => message.role !== "system").map(message => message.content).join("\n\n");
      const session = new config.runtime.LlamaChatSession({ contextSequence: context.getSequence(), systemPrompt: instructions || undefined });
      const inputBudget = context.contextSize - 1152 - model.tokenize(instructions).length;
      if (inputBudget < 64) throw new Error("Local model context is too small for extraction");
      const prompt = model.detokenize(model.tokenize(text).slice(-inputBudget));
      return await session.prompt(prompt, { signal, maxTokens: 1024, temperature: 0 });
    } finally {
      await context.dispose();
    }
  };
}

export function localWikiQueryExpansion(config) {
  const load = lazyLlamaModel(config);
  return async (query, signal) => {
    const { llama, model } = await load();
    signal.throwIfAborted();
    const grammar = await llama.createGrammar({ grammar: 'root ::= line+\nline ::= ("lex" | "vec" | "hyde") ": " [^\\n]+ "\\n"' });
    const context = await model.createContext({ contextSize: 2048 });
    try {
      const session = new config.runtime.LlamaChatSession({ contextSequence: context.getSequence() });
      const output = await session.prompt(`/no_think Expand this search query: ${query}`, {
        grammar, signal, maxTokens: 200, temperature: 0.7, topK: 20, topP: 0.8,
      });
      return [...new Set(output.split("\n").flatMap(line => {
        const value = /^(?:lex|vec|hyde):\s*(.+)$/.exec(line)?.[1]?.trim();
        return value && value !== query ? [value.slice(0, 300)] : [];
      }))].slice(0, 2);
    } finally {
      await context.dispose();
    }
  };
}

export function localWikiReranking(config) {
  const load = lazyLlamaModel(config);
  return async (query, documents, signal) => {
    const { model } = await load();
    signal.throwIfAborted();
    const context = await model.createRankingContext({ contextSize: 2048 });
    try {
      const scores = [];
      for (const document of documents) {
        signal.throwIfAborted();
        scores.push(await context.rank(query, document));
      }
      return scores;
    } finally {
      await context.dispose();
    }
  };
}
