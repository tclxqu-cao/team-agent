import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  RELEASE_PACKAGE_DIRECTORIES,
  compareAgentRoamVersions,
  createGitClient,
  createGithubClient,
  inspectPublication,
  loadReleaseManifest,
  loadReleaseSet,
  moveReleaseTag,
  publishPreviewRelease,
  redactReleaseError,
  syncGithubRelease,
  verifyRegistryArtifacts,
  writeReleaseManifest,
} from "./agentroam-release-lib.mjs";

test("loads one ordered seven-package release set with launcher last", async () => {
  const fixture = await releaseFixture();
  assert.equal(fixture.releaseSet.packages.length, 7);
  assert.equal(fixture.releaseSet.packages.at(-1).name, "agentroam");
  assert.equal(fixture.releaseSet.installers.length, 2);
});

test("round-trips and revalidates an artifact-only release manifest", async () => {
  const fixture = await releaseFixture();
  const path = resolve(fixture.releaseSet.artifactDirectory, "release-manifest.json");
  await writeReleaseManifest(fixture.releaseSet, path);
  const written = JSON.parse(await (await import("node:fs/promises")).readFile(path, "utf8"));
  assert.equal(written.schemaVersion, 2);
  assert.equal(written.channel, "preview");
  const loaded = await loadReleaseManifest(path);
  assert.deepEqual(loaded.packages.map((item) => item.name), fixture.releaseSet.packages.map((item) => item.name));
  assert.equal(loaded.version, fixture.releaseSet.version);
});

test("blocks a stable release when either Desktop installer is absent", async () => {
  const fixture = await releaseFixture();
  for (const directory of RELEASE_PACKAGE_DIRECTORIES) {
    const path = resolve(fixture.root, directory, "package.json");
    const value = JSON.parse(await (await import("node:fs/promises")).readFile(path, "utf8"));
    value.version = "0.2.0";
    if (value.optionalDependencies) value.optionalDependencies = Object.fromEntries(Object.keys(value.optionalDependencies).map((name) => [name, "0.2.0"]));
    await writeFile(path, `${JSON.stringify(value)}\n`);
  }
  await assert.rejects(loadReleaseSet(fixture.root), /requires both Desktop installers/);
});

test("rejects extra checksum entries in an artifact-only manifest", async () => {
  const fixture = await releaseFixture();
  const path = resolve(fixture.releaseSet.artifactDirectory, "release-manifest.json");
  await writeReleaseManifest(fixture.releaseSet, path);
  await writeFile(resolve(fixture.releaseSet.artifactDirectory, "unexpected.txt"), "unexpected");
  await appendFile(resolve(fixture.releaseSet.artifactDirectory, "SHA256SUMS"), `${hash("unexpected")}  unexpected.txt\n`);
  await assert.rejects(loadReleaseManifest(path), /must contain exactly/);
});

test("classifies absent, partial, and complete registry state", async () => {
  const { releaseSet, contents } = await releaseFixture();
  const client = fakeNpm(contents);
  assert.equal((await inspectPublication(releaseSet, client)).state, "absent");
  client.present.add(releaseSet.packages[0].name);
  assert.equal((await inspectPublication(releaseSet, client)).state, "partial");
  for (const item of releaseSet.packages) client.present.add(item.name);
  assert.equal((await inspectPublication(releaseSet, client)).state, "complete");
});

test("compares preview and stable AgentRoam versions monotonically", () => {
  assert.equal(compareAgentRoamVersions("0.2.0-preview.12", "0.2.0-preview.11"), 1);
  assert.equal(compareAgentRoamVersions("0.2.0-preview.12", "0.2.0"), -1);
  assert.equal(compareAgentRoamVersions("0.3.0-preview.1", "0.2.0"), 1);
  assert.equal(compareAgentRoamVersions("0.2.0", "0.2.0"), 0);
});

test("resumes partial preview publication platform-first and launcher-last", async () => {
  const { releaseSet, contents } = await releaseFixture();
  const client = fakeNpm(contents);
  client.present.add(releaseSet.packages[0].name);
  client.tags.preview = Object.fromEntries(releaseSet.packages.map((item) => [item.name, releaseSet.version]));
  const result = await publishPreviewRelease(releaseSet, { npmClient: client, visibilityDelayMs: 0 });
  assert.deepEqual(result.published, releaseSet.packages.slice(1).map((item) => item.name));
  assert.equal(client.calls.filter((value) => value.startsWith("publish:")).at(-1), "publish:agentroam");
});

test("polls bounded registry visibility after publish", async () => {
  const { releaseSet, contents } = await releaseFixture();
  const client = fakeNpm(contents, { visibilityDelay: 2 });
  client.tags.preview = Object.fromEntries(releaseSet.packages.map((item) => [item.name, releaseSet.version]));
  const sleeps = [];
  await publishPreviewRelease(releaseSet, {
    npmClient: client,
    visibilityAttempts: 4,
    visibilityDelayMs: 1,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.ok(sleeps.length >= releaseSet.packages.length);
});

test("retries remote tarball downloads after metadata becomes visible", async () => {
  const { releaseSet, contents } = await releaseFixture();
  const client = fakeNpm(contents);
  for (const item of releaseSet.packages) client.present.add(item.name);
  const download = client.download.bind(client);
  let failures = 2;
  client.download = async (name, version) => {
    if (name === releaseSet.packages[0].name && failures-- > 0) throw new Error("tarball not visible");
    return download(name, version);
  };
  const sleeps = [];
  await verifyRegistryArtifacts(releaseSet, client, {
    artifactAttempts: 3,
    artifactDelayMs: 1,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.deepEqual(sleeps, [1, 1]);
});

test("rejects a registry tarball checksum mismatch", async () => {
  const { releaseSet, contents } = await releaseFixture();
  const client = fakeNpm(contents);
  for (const item of releaseSet.packages) client.present.add(item.name);
  client.downloads.set(releaseSet.packages[2].name, Buffer.from("tampered"));
  await assert.rejects(verifyRegistryArtifacts(releaseSet, client), /registry checksum mismatch/);
});

test("restores preview tags when publication fails after a partial move", async () => {
  const { releaseSet, contents } = await releaseFixture();
  const client = fakeNpm(contents);
  for (const item of releaseSet.packages) client.tags.preview[item.name] = "0.2.0-preview.10";
  client.downloads.set(releaseSet.packages[1].name, Buffer.from("tampered"));
  await assert.rejects(publishPreviewRelease(releaseSet, {
    npmClient: client,
    visibilityDelayMs: 0,
  }), /prior tags restored/);
  assert.deepEqual(new Set(Object.values(client.tags.preview)), new Set(["0.2.0-preview.10"]));
});

test("compensates dist-tags when an intermediate promotion fails", async () => {
  const { releaseSet, contents } = await releaseFixture();
  const client = fakeNpm(contents);
  for (const item of releaseSet.packages) {
    client.present.add(item.name);
    client.tags.latest[item.name] = "0.2.0-preview.10";
  }
  client.failTagFor = releaseSet.packages[2].name;
  await assert.rejects(moveReleaseTag(releaseSet, {
    npmClient: client,
    tag: "latest",
    targetVersion: releaseSet.version,
  }), /prior tags restored/);
  assert.deepEqual(new Set(Object.values(client.tags.latest)), new Set(["0.2.0-preview.10"]));
});

test("pushes the exact source commit to a safe GitHub branch without force", async () => {
  const calls = [];
  const client = createGitClient({ run: async (...args) => calls.push(args) });
  await client.pushBranch("origin", "c".repeat(40), "main");
  assert.deepEqual(calls, [["git", ["push", "origin", `${"c".repeat(40)}:refs/heads/main`], {}]]);
  await assert.rejects(client.pushBranch("origin", "c".repeat(40), "../main"), /invalid git branch/);
  await assert.rejects(client.pushBranch("origin", "c".repeat(40), "release//next"), /invalid git branch/);
});

test("preserves retryable synchronization failures and redacts secrets", async () => {
  const { releaseSet } = await releaseFixture();
  const failure = new Error("token=github_supersecret");
  failure.retryable = true;
  await assert.rejects(syncGithubRelease(releaseSet, {
    sourceCommit: "b".repeat(40),
    gitClient: { pushBranch: async () => undefined, pushTag: async () => undefined },
    githubClient: { getReleaseByTag: async () => { throw failure; } },
  }), (error) => {
    assert.equal(error.retryable, true);
    return true;
  });
  assert.equal(redactReleaseError(failure.message), "token=[REDACTED]");
});

test("drives the GitHub release API with bearer auth and repo-scoped asset paths", async () => {
  const calls = [];
  const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  const client = createGithubClient({
    owner: "tclxqu-cao",
    repo: "team-agent",
    token: "ghp_supersecret",
    request: async (url, init = {}) => {
      const target = String(url);
      calls.push({ url: target, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
      if (/\/releases\/tags\/v1$/.test(target)) return new Response(null, { status: 404 });
      if (/\/releases\/assets\/9$/.test(target)) return new Response(null, { status: 204 });
      return json({ id: 42, html_url: "https://github.com/tclxqu-cao/team-agent/releases/tag/v1" });
    },
  });

  assert.equal(await client.getReleaseByTag("v1"), null);

  const created = await client.createRelease({ tagName: "v1", name: "AgentRoam 1.0.0", body: "b", targetCommitish: "a".repeat(40), prerelease: true });
  assert.equal(created.id, 42);
  const createCall = calls.at(-1);
  assert.equal(createCall.method, "POST");
  assert.equal(createCall.url, "https://api.github.com/repos/tclxqu-cao/team-agent/releases");
  assert.match(createCall.headers.Authorization, /^Bearer /);
  assert.deepEqual(JSON.parse(createCall.body), {
    tag_name: "v1",
    name: "AgentRoam 1.0.0",
    body: "b",
    target_commitish: "a".repeat(40),
    draft: false,
    prerelease: true,
  });

  // 删除资产走 /releases/assets/<id>，不在 release 路径下。
  await client.deleteAsset(42, 9);
  assert.equal(calls.at(-1).url, "https://api.github.com/repos/tclxqu-cao/team-agent/releases/assets/9");
  assert.equal(calls.at(-1).method, "DELETE");
});

test("rejects GitHub asset download URLs outside the configured repository", async () => {
  const client = createGithubClient({ owner: "tclxqu-cao", repo: "team-agent", token: "t", request: async () => new Response(null, { status: 200 }) });
  await assert.rejects(client.downloadAsset({ url: "https://evil.example.com/repos/tclxqu-cao/team-agent/releases/assets/1" }), /outside the configured repository/);
  await assert.rejects(client.downloadAsset({ url: "https://api.github.com/repos/other/repo/releases/assets/1" }), /outside the configured repository/);
  await assert.rejects(client.downloadAsset({}), /no download URL/);
});

test("creates a preview release on GitHub and uploads installers plus checksums", async () => {
  const { releaseSet } = await releaseFixture();
  const calls = [];
  const created = [];
  const result = await syncGithubRelease(releaseSet, {
    sourceCommit: "a".repeat(40),
    gitClient: {
      pushBranch: async (...args) => calls.push(["branch", ...args]),
      pushTag: async (...args) => calls.push(["tag", ...args]),
    },
    githubClient: {
      getReleaseByTag: async () => null,
      createRelease: async (value) => { created.push(value); return { id: 77, html_url: "https://github.com/tclxqu-cao/team-agent/releases/tag/v0.2.0-preview.11" }; },
      updateRelease: async () => { throw new Error("unexpected update"); },
      listAssets: async () => [],
      deleteAsset: async () => undefined,
      uploadAsset: async (_id, _path, name) => calls.push(["upload", name]),
    },
  });

  assert.equal(result.branch, "main");
  assert.equal(result.remote, "origin");
  assert.equal(result.releaseId, 77);
  assert.equal(result.htmlUrl, "https://github.com/tclxqu-cao/team-agent/releases/tag/v0.2.0-preview.11");
  assert.deepEqual(result.uploaded, ["install-agentroam.sh", "install-agentroam.ps1", "SHA256SUMS"]);
  assert.deepEqual(calls.slice(0, 2), [
    ["branch", "origin", "a".repeat(40), "main"],
    ["tag", "origin", "a".repeat(40), "v0.2.0-preview.11"],
  ]);
  // preview 线必须标成 prerelease。
  assert.equal(created[0].prerelease, true);
  assert.equal(created[0].targetCommitish, "a".repeat(40));
  assert.equal(created[0].body, "AgentRoam 0.2.0-preview.11");
});

test("marks a stable GitHub release as non-prerelease and reuses an existing release", async () => {
  const { releaseSet } = await releaseFixture();
  const updated = [];
  const artifactNames = ["install-agentroam.sh", "install-agentroam.ps1", "SHA256SUMS"];
  // 稳定版必须走远端校验：假装资产已在远端，且字节与本地一致。
  const descriptors = await Promise.all(artifactNames.map(async (name) => {
    const bytes = await readFile(resolve(releaseSet.artifactDirectory, name));
    return { id: name, name, size: bytes.length, url: `https://api.github.com/repos/tclxqu-cao/team-agent/releases/assets/${name}` };
  }));
  const result = await syncGithubRelease({ ...releaseSet, version: "0.2.0" }, {
    sourceCommit: "b".repeat(40),
    gitClient: { pushBranch: async () => undefined, pushTag: async () => undefined },
    githubClient: {
      getReleaseByTag: async () => ({ id: 5, body: "旧说明" }),
      createRelease: async () => { throw new Error("unexpected create"); },
      updateRelease: async (id, value) => { updated.push([id, value]); return { id, html_url: "https://github.com/tclxqu-cao/team-agent/releases/tag/v0.2.0" }; },
      listAssets: async () => descriptors,
      deleteAsset: async () => { throw new Error("unexpected delete"); },
      uploadAsset: async () => { throw new Error("unexpected upload"); },
      downloadAsset: async (asset) => readFile(resolve(releaseSet.artifactDirectory, asset.name)),
    },
  });
  assert.equal(result.releaseId, 5);
  assert.equal(result.tag, "v0.2.0");
  assert.deepEqual(result.uploaded, []);
  assert.equal(updated[0][0], 5);
  assert.equal(updated[0][1].prerelease, false);
  // 未显式给 body 时沿用远端已有的说明。
  assert.equal(updated[0][1].body, "旧说明");
});

test("publishes assets from the merge tag without pushing the default branch", async () => {
  const { root, releaseSet: { artifactDirectory, version, checksumPath } } = await releaseFixture();
  const desktopFiles = [`AgentRoam-${version}-arm64.dmg`, `AgentRoam-Setup-${version}-x64.exe`];
  for (const fileName of desktopFiles) {
    await writeFile(resolve(artifactDirectory, fileName), fileName);
    await appendFile(checksumPath, `${hash(fileName)}  ${fileName}\n`);
  }
  const releaseSet = await loadReleaseSet(root);
  const manifestPath = resolve(artifactDirectory, "release-manifest.json");
  await writeReleaseManifest(releaseSet, manifestPath);
  const sourceCommit = "b".repeat(40);
  const gitCalls = [];
  const assets = new Map();
  const downloaded = [];
  const result = await syncGithubRelease(await loadReleaseManifest(manifestPath), {
    sourceCommit,
    tagOnly: true,
    gitClient: createGitClient({ run: async (...args) => gitCalls.push(args) }),
    githubClient: {
      getReleaseByTag: async () => null,
      createRelease: async (value) => {
        assert.equal(value.targetCommitish, sourceCommit);
        return { id: 5 };
      },
      listAssets: async () => [...assets].map(([name, bytes]) => ({ name, size: bytes.length })),
      uploadAsset: async (_id, path, name) => { assets.set(name, await readFile(path)); },
      downloadAsset: async ({ name }) => {
        downloaded.push(name);
        return assets.get(name);
      },
    },
  });
  assert.equal(result.branch, null);
  assert.deepEqual(gitCalls, [["git", ["push", "origin", `${sourceCommit}:refs/tags/${result.tag}`], {}]]);
  assert.deepEqual(result.uploaded, [
    "install-agentroam.sh", "install-agentroam.ps1", ...desktopFiles, "release-manifest.json", "SHA256SUMS",
  ]);
  assert.deepEqual(downloaded, result.uploaded);
});

test("refuses to sync a stable release when remote asset verification is unavailable", async () => {
  const { releaseSet } = await releaseFixture();
  await assert.rejects(syncGithubRelease({ ...releaseSet, version: "0.2.0" }, {
    sourceCommit: "b".repeat(40),
    gitClient: { pushBranch: async () => undefined, pushTag: async () => undefined },
    githubClient: {
      getReleaseByTag: async () => ({ id: 5 }),
      createRelease: async () => { throw new Error("unexpected create"); },
      updateRelease: async (id) => ({ id }),
      listAssets: async () => [],
      deleteAsset: async () => undefined,
      uploadAsset: async () => undefined,
    },
  }), /requires remote asset verification/);
});

async function releaseFixture(versionByName = {}) {
  const root = await mkdtemp(resolve(tmpdir(), "agentroam-release-"));
  const artifactDirectory = resolve(root, "dist/cli-release");
  await mkdir(artifactDirectory, { recursive: true });
  const version = "0.2.0-preview.11";
  const names = [
    "agentroam-runtime-darwin-arm64",
    "agentroam-runtime-win32-x64",
    "agentroam-cloudflared-darwin-arm64",
    "agentroam-cloudflared-win32-x64",
    "agentroam-tui-darwin-arm64",
    "@caoqu/agentroam-tui-win32-x64",
    "agentroam",
  ];
  const checksumLines = [];
  const contents = new Map();
  for (let index = 0; index < RELEASE_PACKAGE_DIRECTORIES.length; index += 1) {
    const directory = RELEASE_PACKAGE_DIRECTORIES[index];
    await mkdir(resolve(root, directory), { recursive: true });
    const itemVersion = versionByName[names[index]] ?? version;
    await writeFile(resolve(root, directory, "package.json"), `${JSON.stringify({ name: names[index], version: itemVersion, ...(index === names.length - 1 ? { optionalDependencies: Object.fromEntries(names.slice(0, -1).map((name) => [name, versionByName[name] ?? version])) } : {}) })}\n`);
    const fileName = `${names[index].replace(/^@/, "").replaceAll("/", "-")}-${itemVersion}.tgz`;
    const content = Buffer.from(`tarball:${names[index]}`);
    contents.set(names[index], content);
    await writeFile(resolve(artifactDirectory, fileName), content);
    checksumLines.push(`${hash(content)}  ${fileName}`);
  }
  for (const fileName of ["install-agentroam.sh", "install-agentroam.ps1"]) {
    const content = Buffer.from(`installer:${fileName}`);
    await writeFile(resolve(artifactDirectory, fileName), content);
    checksumLines.push(`${hash(content)}  ${fileName}`);
  }
  await writeFile(resolve(artifactDirectory, "SHA256SUMS"), `${checksumLines.sort().join("\n")}\n`);
  return { root, contents, releaseSet: await loadReleaseSet(root) };
}

function fakeNpm(contents, options = {}) {
  const present = new Set();
  const calls = [];
  const downloads = new Map(contents);
  const visibility = new Map();
  const tags = { preview: {}, latest: {} };
  return {
    present,
    calls,
    downloads,
    tags,
    failTagFor: undefined,
    async getVersion(name) {
      const remaining = visibility.get(name);
      if (remaining > 0) {
        visibility.set(name, remaining - 1);
        return null;
      }
      return present.has(name) ? { version: "0.2.0-preview.11" } : null;
    },
    async publish(path) {
      const item = [...contents.keys()].find((name) => basenameFor(name) === path.split("/").at(-1));
      calls.push(`publish:${item}`);
      present.add(item);
      tags.preview[item] = "0.2.0-preview.11";
      visibility.set(item, options.visibilityDelay ?? 0);
    },
    async download(name) {
      calls.push(`download:${name}`);
      return downloads.get(name);
    },
    async getTag(name, tag) {
      return tags[tag][name] ?? null;
    },
    async setTag(name, version, tag) {
      calls.push(`tag:${name}:${tag}:${version}`);
      if (this.failTagFor === name && version === "0.2.0-preview.11") throw new Error("tag failure");
      tags[tag][name] = version;
    },
    async removeTag(name, tag) {
      delete tags[tag][name];
    },
  };
}

function basenameFor(name) {
  return `${name.replace(/^@/, "").replaceAll("/", "-")}-0.2.0-preview.11.tgz`;
}

function hash(content) {
  return createHash("sha256").update(content).digest("hex");
}

test("mixed versions survive collection and artifact manifest round-trip", async () => {
  const { releaseSet } = await releaseFixture({ "agentroam-runtime-win32-x64": "0.2.0-preview.10" });
  assert.equal(releaseSet.version, "0.2.0-preview.11");
  assert.equal(releaseSet.packages[1].version, "0.2.0-preview.10");
  assert.equal(releaseSet.packages[1].reused, true);
  const path = resolve(releaseSet.artifactDirectory, "release-manifest.json");
  await writeReleaseManifest(releaseSet, path);
  const loaded = await loadReleaseManifest(path);
  assert.equal(loaded.packages[1].version, "0.2.0-preview.10");
  assert.equal(loaded.packages[1].reused, true);
});

test("only launcher is uploaded; reused exact versions are verified without tag changes", async () => {
  const versions = Object.fromEntries(RELEASE_PACKAGE_DIRECTORIES.slice(0, -1).map((directory) => [directory.replace("packages/", "agentroam-").replace("agentroam-tui-win32-x64", "@caoqu/agentroam-tui-win32-x64"), "0.2.0-preview.10"]));
  const { releaseSet, contents } = await releaseFixture(versions);
  const client = fakeNpm(contents);
  const queried = [];
  const getVersion = client.getVersion.bind(client);
  client.getVersion = async (name, version) => { queried.push([name, version]); return getVersion(name, version); };
  for (const item of releaseSet.packages.slice(0, -1)) {
    client.present.add(item.name);
    client.tags.preview[item.name] = "0.2.0-preview.12";
  }
  const result = await publishPreviewRelease(releaseSet, { npmClient: client });
  assert.deepEqual(result.published, ["agentroam"]);
  assert.ok(queried.some(([name, version]) => name === "agentroam-runtime-win32-x64" && version === "0.2.0-preview.10"));
  assert.ok(releaseSet.packages.slice(0, -1).every((item) => client.tags.preview[item.name] === "0.2.0-preview.12"));
  assert.equal(client.tags.preview.agentroam, "0.2.0-preview.11");
});

test("a missing reused dependency cannot be republished or allow launcher publication", async () => {
  const { releaseSet, contents } = await releaseFixture({ "agentroam-runtime-darwin-arm64": "0.2.0-preview.10" });
  const client = fakeNpm(contents);
  await assert.rejects(publishPreviewRelease(releaseSet, { npmClient: client }), /reused package is unavailable/);
  assert.equal(client.calls.filter((call) => call.startsWith("publish:")).length, 0);
});

test("rollback uses each dependency pin from the target launcher", async () => {
  const { releaseSet, contents } = await releaseFixture({ "agentroam-runtime-win32-x64": "0.2.0-preview.10" });
  const client = fakeNpm(contents);
  for (const item of releaseSet.packages) client.present.add(item.name);
  await moveReleaseTag(releaseSet, { npmClient: client, tag: "latest", targetVersion: releaseSet.version });
  assert.equal(client.tags.latest["agentroam-runtime-win32-x64"], "0.2.0-preview.10");
  assert.equal(client.tags.latest.agentroam, "0.2.0-preview.11");
});
