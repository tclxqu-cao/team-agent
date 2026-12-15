import { createServer, request } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_MARKDOWN_PREVIEW_BYTES } from "./markdown-preview.mjs";
import { serveMarkdownPreview, servePreviewFile } from "./file-preview-service.mjs";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function fetchPreview(range?: string, method = "GET", content = "0123456789") {
  const directory = mkdtempSync(join(tmpdir(), "file-preview-stream-"));
  directories.push(directory);
  const file = join(directory, "sample.txt");
  writeFileSync(file, content);
  const server = createServer((req, res) => {
    void servePreviewFile(req, res, file, "text/plain").catch((error) => {
      res.writeHead(500).end(error.message);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test address");

  try {
    return await new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
      const responseHeaders: Record<string, string | string[] | undefined> = {};
      const req = request({ hostname: "127.0.0.1", port: address.port, method, headers: range ? { range } : {} }, (res) => {
        Object.assign(responseHeaders, res.headers);
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: responseHeaders, body }));
      });
      req.on("error", reject);
      req.end();
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("servePreviewFile", () => {
  it("rejects directories before writing response headers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "file-preview-directory-"));
    directories.push(directory);

    await expect(servePreviewFile(
      { headers: {}, method: "GET" } as any,
      {} as any,
      directory,
      "application/octet-stream",
    )).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("streams a full file with private range-aware headers", async () => {
    const result = await fetchPreview();
    expect(result.status).toBe(200);
    expect(result.body).toBe("0123456789");
    expect(result.headers["accept-ranges"]).toBe("bytes");
    expect(result.headers["content-length"]).toBe("10");
    expect(result.headers["cache-control"]).toBe("private, no-store");
  });

  it("streams one byte range", async () => {
    const result = await fetchPreview("bytes=2-5");
    expect(result.status).toBe(206);
    expect(result.body).toBe("2345");
    expect(result.headers["content-range"]).toBe("bytes 2-5/10");
    expect(result.headers["content-length"]).toBe("4");
  });

  it.each([
    ["bytes=6-", "6789", "bytes 6-9/10"],
    ["bytes=-3", "789", "bytes 7-9/10"],
  ])("streams %s", async (range, body, contentRange) => {
    const result = await fetchPreview(range);
    expect(result.status).toBe(206);
    expect(result.body).toBe(body);
    expect(result.headers["content-range"]).toBe(contentRange);
  });

  it("supports HEAD without a body", async () => {
    const result = await fetchPreview(undefined, "HEAD");
    expect(result.status).toBe(200);
    expect(result.body).toBe("");
    expect(result.headers["content-length"]).toBe("10");
  });

  it("returns 416 for an invalid range", async () => {
    const result = await fetchPreview("bytes=20-");
    expect(result.status).toBe(416);
    expect(result.headers["content-range"]).toBe("bytes */10");
  });

  it("serves empty files without opening an invalid stream range", async () => {
    const result = await fetchPreview(undefined, "GET", "");
    expect(result.status).toBe(200);
    expect(result.body).toBe("");
    expect(result.headers["content-length"]).toBe("0");
    expect(result.headers["content-type"]).toBe("text/plain");
    expect(result.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("serveMarkdownPreview", () => {
  async function fetchMarkdown(method = "GET", content = "# Rendered", url = "/") {
    const directory = mkdtempSync(join(tmpdir(), "markdown-preview-stream-"));
    directories.push(directory);
    const file = join(directory, "README.md");
    writeFileSync(file, content);
    const server = createServer((req, res) => {
      void serveMarkdownPreview(req, res, file).catch((error) => {
        res.writeHead(500).end(error.message);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test address");

    try {
      return await new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
        const responseHeaders: Record<string, string | string[] | undefined> = {};
        const req = request({ hostname: "127.0.0.1", port: address.port, method, path: url }, (res) => {
          Object.assign(responseHeaders, res.headers);
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => { body += chunk; });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: responseHeaders, body }));
        });
        req.on("error", reject);
        req.end();
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("returns a private sandboxed HTML document", async () => {
    const result = await fetchMarkdown("GET", "# Rendered\n\n<script>alert(1)</script>");

    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(result.headers["cache-control"]).toBe("private, no-store");
    expect(result.headers["x-content-type-options"]).toBe("nosniff");
    expect(result.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(result.headers["content-security-policy"]).not.toContain("allow-scripts");
    expect(result.body).toContain("<h1>Rendered</h1>");
    expect(result.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(Number(result.headers["content-length"])).toBe(Buffer.byteLength(result.body));
  });

  it("loads Mermaid only through the nonce and preserves the escaped source", async () => {
    const source = "```Mermaid\nflowchart LR\nA[\"研发 & <script>\"] --> B\n```";
    const result = await fetchMarkdown("GET", source);
    const policy = String(result.headers["content-security-policy"]);
    const nonce = policy.match(/script-src 'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();
    expect(policy).toContain("sandbox allow-scripts");
    expect(policy).not.toContain("allow-same-origin");
    expect(result.body).toContain(`<script nonce="${nonce}" src="?markdown-mermaid=1" defer></script>`);
    expect(result.body).toContain('<details open><summary><span>源码</span><span>图表</span>');
    expect(result.body).toContain('aria-label="全屏查看 Mermaid 图表" aria-haspopup="dialog" hidden');
    expect(result.body).toContain('<dialog class="md-mermaid-fullscreen"');
    expect(result.body).toContain("研发 &amp; &lt;script&gt;");

    const runtime = await fetchMarkdown("HEAD", source, "/README.md?markdown-mermaid=1");
    expect(runtime.status).toBe(200);
    expect(runtime.headers["content-type"]).toContain("text/javascript");
    expect(Number(runtime.headers["content-length"])).toBeGreaterThan(0);
    expect(runtime.body).toBe("");
  });

  it("returns the rendered document length without a HEAD body", async () => {
    const get = await fetchMarkdown();
    const head = await fetchMarkdown("HEAD");

    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    expect(head.headers["content-length"]).toBe(get.headers["content-length"]);
  });

  it("uses the supplied palette inside a sandboxed Markdown document", async () => {
    const theme = new URLSearchParams({
      "md-bg": "#202630",
      "md-text": "#e4ebf4",
      "md-accent": "color(srgb 0.64 0.73 0.82)",
      "md-scheme": "dark",
    });
    const result = await fetchMarkdown("GET", "# Rendered", `/README.md?${theme}`);

    expect(result.status).toBe(200);
    expect(result.headers["content-security-policy"]).toContain("sandbox");
    expect(result.body).toContain("--md-preview-bg: #202630;");
    expect(result.body).toContain("--md-preview-text: #e4ebf4;");
    expect(result.body).toContain("--md-preview-accent: color(srgb 0.64 0.73 0.82);");
    expect(result.body).toContain("--md-preview-scheme: dark;");
  });

  it("returns an isolated capacity message for oversized Markdown", async () => {
    const result = await fetchMarkdown("GET", "x".repeat(MAX_MARKDOWN_PREVIEW_BYTES + 1));

    expect(result.status).toBe(413);
    expect(result.body).toContain("文件超过 8 MiB");
    expect(result.body).not.toContain("x".repeat(1024));
  });
});
