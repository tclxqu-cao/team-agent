import { basename, join, relative, sep } from "node:path";

// The AgentRoam process only exposes session, filesystem, content, task and search routes.
// Keep the configuration, storage and authentication modules used by the OpenViking server.
const excludedPackages = new Set([
  "litellm", "lark_oapi", "grpc", "grpcio", "boto3", "botocore", "s3transfer",
  "scrapy", "twisted", "parsel", "queuelib", "itemloaders", "itemadapter",
  "trafilatura", "cairosvg", "cssselect2", "pdfplumber", "pdfminer", "pdfminer_six",
  "pypdfium2", "pypdfium2_raw", "feedparser", "firecrawl_anydoc", "anydoc",
  "lxml", "lxml_html_clean", "readability", "readability_lxml", "hf_xet", "huggingface_hub",
  "tokenizers", "mcp", "mcp_types",
]);
const excludedFiles = [
  "vikingbot", "openviking/bin", "openviking/web_studio", "openviking_cli/doctor.py",
  "openviking_cli/rust_cli.py", "openviking_cli/server_bootstrap.py", "openviking_cli/setup_wizard.py",
  "openviking_cli/volcengine_setup.py", "openviking/server/mcp_endpoint.py",
  "openviking/server/routers/bot.py", "openviking/server/routers/bot_studio.py", "openviking/server/routers/console.py",
  "openviking/server/routers/mcps.py", "openviking/server/routers/webdav.py", "openviking/service/mcp",
];

export function openVikingCoreFile(root, file) {
  const name = relative(root, file).split(sep).join("/");
  const top = name.split("/")[0];
  const distribution = top.endsWith(".dist-info") ? top.slice(0, -10).split(/-(?=\d)/)[0] : top;
  if (excludedPackages.has(distribution) || excludedFiles.some(prefix => name === prefix || name.startsWith(prefix + "/"))) return false;
  return ![join(root, "bin", "openviking-server"), join(root, "bin", "ov"), join(root, "bin", "ov.exe")].includes(file)
    && basename(file) !== "vikingbot.exe";
}
