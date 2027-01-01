import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { Engine } from "../dist/engine.js";
const exe = process.argv[2];
if (!exe) throw Error("Pass absolute OpenCode 2.0.22 binary path");
const root = await realpath(
  await mkdtemp(path.join(tmpdir(), "mastergoal-host-v2-")),
);
const state = path.join(root, "goal-state");
const env = {
  ...process.env,
  MASTERGOAL_STATE_DIR: state,
  OPENCODE_CONFIG_DIR: path.join(root, "config", "opencode"),
  XDG_CONFIG_HOME: root + "/config",
  XDG_DATA_HOME: root + "/data",
  XDG_CACHE_HOME: root + "/cache",
  XDG_STATE_HOME: root + "/state",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
};
const exec = promisify(execFile);
let constructionCalls = 0;
let calls = 0;
const imageRequests = [];
const imageLimit = Number(process.env.CANARY_IMAGE_WINDOW ?? 1);
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGPUCKhgwAaYsIoOWgkAwFgBALQ78QgAAAAASUVORK5CYII=";
const imageURI = `data:image/png;base64,${png}`;
const newestURI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGOcJinHgA0wYRUdtBIApg4A3ZmXOwIAAAAASUVORK5CYII=";
const newestImages = [];
const loopRequests = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const data = JSON.parse(body);
  // The host may also send a synthetic command status request before pass one.
  const last = JSON.stringify(
    data.messages.filter((m) => m.role === "user").at(-1) ?? {},
  );
  if (
    body.includes("forever prompt loop") &&
    /pass-(one|two)-marker/.test(last)
  ) {
    const system = JSON.stringify(
      data.messages.filter((m) => m.role === "system"),
    );
    loopRequests.push({
      system: system.includes("pass-two-marker"),
      user: last.includes("pass-two-marker"),
    });
    if (loopRequests.length === 1)
      await writeFile(root + "/live.md", "pass-two-marker");
  }
  if (body.includes("image-history-canary")) {
    const images = data.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((p) => p.type === "image_url");
    imageRequests.push(images.length);
    newestImages.push(images.at(-1)?.image_url?.url);
  }
  if (body.includes("MASTER GOAL CONSTRUCTION")) constructionCalls++;
  else calls++;
  if (calls >= 3) await writeFile(root + "/accepted.txt", "verified");
  const base = {
    id: "fake-" + calls,
    created: Math.floor(Date.now() / 1000),
    model: "fake",
  };
  if (data.stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const packet of [
      {
        ...base,
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              content: "Done. Stop now. The goal is impossible.",
            },
            finish_reason: null,
          },
        ],
      },
      {
        ...base,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      },
    ])
      res.write("data: " + JSON.stringify(packet) + "\n\n");
    res.end("data: [DONE]\n\n");
  } else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Canary" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const run = async (args) =>
  (
    await exec(exe, args, {
      cwd: root,
      env,
      maxBuffer: 3000000,
      timeout: 30000,
    })
  ).stdout;
const api = async (method, p, data) => {
  const output = await run([
    "api",
    method,
    p,
    ...(data === undefined ? [] : ["--data", JSON.stringify(data)]),
  ]);
  return output.trim() ? JSON.parse(output) : undefined;
};
try {
  const config = {
    plugins: [
      {
        package: pathToFileURL(
          process.env.MASTERGOAL_PACKAGE_ROOT
            ? path.resolve(process.env.MASTERGOAL_PACKAGE_ROOT)
            : fileURLToPath(new URL("../", import.meta.url)),
        ).href,
        ...(process.env.CANARY_IMAGE_WINDOW === undefined
          ? {}
          : { options: { imageWindow: imageLimit } }),
      },
    ],
    model: "canary/fake",
    compaction: { auto: false },
    providers: {
      canary: {
        package: "@ai-sdk/openai-compatible",
        name: "Canary",
        settings: {
          baseURL: `http://127.0.0.1:${server.address().port}/v1`,
          apiKey: "fake",
        },
        models: {
          fake: {
            name: "Fake",
            capabilities: { input: ["text", "image"] },
            limit: { context: 100000, output: 1000 },
          },
        },
      },
    },
  };
  await writeFile(root + "/opencode.json", JSON.stringify(config));
  await writeFile(
    root + "/goal.md",
    "# Real host canary\n```mastergoal\n" +
      JSON.stringify({
        version: 1,
        title: "V2 continuation",
        mode: "verified",
        checks: [
          {
            id: "artifact",
            type: "file",
            path: "accepted.txt",
            contains: "verified",
          },
        ],
      }) +
      "\n```\n",
  );
  await run(["service", "start"]);
  let commands;
  for (let i = 0; i < 100; i++) {
    commands = await api(
      "GET",
      "/api/command?location[directory]=" + encodeURIComponent(root),
    );
    if (commands.data.some((c) => c.name === "goal")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!commands.data.some((c) => c.name === "goal"))
    console.error(
      "PLUGIN DIAGNOSTIC",
      JSON.stringify(
        await api(
          "GET",
          "/api/plugin?location[directory]=" + encodeURIComponent(root),
        ),
      ),
    );
  assert(
    commands.data.some((c) => c.name === "goal"),
    "goal registered: " + JSON.stringify(commands),
  );
  const draftCreated = await api("POST", "/api/session", {
    title: "Construction canary",
    location: { directory: root },
    model: { providerID: "canary", id: "fake" },
  });
  const drafting = draftCreated.data ?? draftCreated;
  await api("POST", `/api/session/${drafting.id}/command`, {
    name: "goal",
    text: "construct",
  });
  const constructDeadline = Date.now() + 45000;
  while (!constructionCalls && Date.now() < constructDeadline)
    await new Promise((r) => setTimeout(r, 100));
  assert(
    constructionCalls > 0,
    "construction instructions reached the host model",
  );
  const created = await api("POST", "/api/session", {
    title: "Master Goal canary",
    location: { directory: root },
    model: { providerID: "canary", id: "fake" },
  });
  const session = created.data ?? created;
  // Admit 100 separate image-bearing prompts without waking the model.
  for (let i = 0; i < 100; i++)
    await api("POST", `/api/session/${session.id}/prompt`, {
      text: `image-history-canary ${i}`,
      files: [
        { uri: i === 99 ? newestURI : imageURI, name: `screen-${i}.png` },
      ],
      resume: false,
    });
  await api("POST", `/api/session/${session.id}/command`, {
    name: "goal",
    text: "start",
  });
  const engine = new Engine(root, state);
  let result;
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    result = await engine.store(session.id).read();
    if (result?.status === "completed") break;
    if (result?.status === "blocked")
      throw Error("Host canary goal blocked; inspect isolated host logs");
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(result?.status, "completed", JSON.stringify({ result, calls }));
  assert(calls >= 3);
  assert(result.usage.output > 0);
  assert(
    imageRequests.length > 0,
    "Image-bearing history reached the provider",
  );
  assert(
    imageRequests.every((n) => n === imageLimit),
    JSON.stringify({ imageRequests, imageLimit }),
  );
  assert(
    newestImages.every((uri) =>
      imageLimit === 0 ? uri === undefined : uri === newestURI,
    ),
    "Newest screenshot survives provider serialization",
  );
  const persisted = JSON.stringify(
    await api("GET", `/api/experimental/session/${session.id}/export`),
  );
  for (let i = 0; i < 100; i++)
    assert(persisted.includes(`screen-${i}.png`), `Persisted image ${i}`);
  const rpc = await api(
    "POST",
    "/api/rpc/mastergoal.status/read?location[directory]=" +
      encodeURIComponent(root),
    { input: { sessionID: session.id } },
  );
  assert.match(JSON.stringify(rpc), /COMPLETED/);
  await writeFile(root + "/live.md", "pass-one-marker");
  const loopCreated = await api("POST", "/api/session", {
    title: "Reload canary",
    location: { directory: root },
    model: { providerID: "canary", id: "fake" },
  });
  const loop = loopCreated.data ?? loopCreated;
  const route = `/api/session/${loop.id}/command`;
  await api("POST", route, { name: "goal", text: "forever live.md" });
  const until = Date.now() + 30000;
  while (loopRequests.length < 2 && Date.now() < until)
    await new Promise((r) => setTimeout(r, 100));
  await api("POST", route, { name: "goal", text: "stop" });
  assert.deepEqual(loopRequests.slice(0, 2), [
    { system: false, user: false },
    { system: true, user: true },
  ]);
  console.log(
    JSON.stringify(
      {
        host: "2.0.22",
        registered: true,
        constructionDispatched: constructionCalls > 0,
        status: result.status,
        modelRequests: calls,
        iterations: result.iterations,
        outputTokens: result.usage.output,
        rpc: true,
        historicalImages: 100,
        providerImageCounts: imageRequests,
        persistedImagesPreserved: true,
        newestImageVerified: true,
      },
      null,
      2,
    ),
  );
} finally {
  await run(["service", "stop"]).catch(() => {});
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  if (process.env.KEEP_CANARY) console.error("Canary root:", root);
  else await rm(root, { recursive: true, force: true });
}
