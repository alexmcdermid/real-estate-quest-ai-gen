import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { DocumentReference, Query } from "firebase-admin/firestore";
import { GENERATION_BUDGET_MS } from "../src/aiSettings.js";
import { GrpcStatus, Timestamp, aiDb, defaultDb } from "../src/firestore.js";
import { generateAiContent } from "../src/index.js";
import { runGeneration } from "../src/runGeneration.js";
import { createFakeAnthropicClient, createJsonMessage } from "./support/fakeAnthropicClient.js";

const scheduledEvent = { jobName: "projects/test/locations/us-west1/jobs/weekly", scheduleTime: "2026-10-26T16:00:00Z" };
const questions = createJsonMessage({ questions: [{
  question: "Which option?", choices: ["A", "B", "C", "D"], correctChoice: 0, explanation: "Correct Answer: 1\n\nBody.",
}] });
const flashcards = createJsonMessage({ flashcards: [{
  front: "Term", back: "Definition", tags: ["definitions"], difficulty: 1,
}] });

test("rules and queue writes target the same valid named database", () => {
  const config = JSON.parse(readFileSync(new URL("../firebase.json", import.meta.url), "utf8"));
  assert.equal(aiDb.databaseId, config.firestore.database);
  assert.equal(aiDb.databaseId, "ai-review");
  assert.equal(defaultDb.databaseId, "(default)");
});

// Keep real Firestore references and queries. Replace network calls with an empty chapter and staged writes.
function mockFirestore({ mock }) {
  const documents = new Map();
  mock.method(DocumentReference.prototype, "get", async function () {
    assert.equal(this.firestore, defaultDb);
    assert.equal(this.path, "metadata/aiContent");
    return { data: () => ({ generationEnabled: true }) };
  });
  mock.method(Query.prototype, "get", async () => ({ docs: [] }));
  mock.method(DocumentReference.prototype, "create", async function (data) {
    assert.equal(this.firestore, aiDb);
    if (documents.has(this.path)) throw Object.assign(new Error("Already exists"), { code: GrpcStatus.ALREADY_EXISTS });
    documents.set(this.path, data);
  });
  mock.method(DocumentReference.prototype, "update", async function (data) {
    documents.set(this.path, { ...documents.get(this.path), ...data });
  });
  mock.method(aiDb, "runTransaction", async (callback) => {
    const writes = new Map();
    const result = await callback({
      get: async (ref) => ({ exists: documents.has(ref.path), get: (field) => documents.get(ref.path)?.[field] }),
      set: (ref, data) => writes.set(ref.path, data),
      update: (ref, data) => writes.set(ref.path, { ...documents.get(ref.path), ...data }),
      delete: (ref) => writes.set(ref.path, null),
    });
    for (const [path, data] of writes) {
      if (data === null) documents.delete(path);
      else documents.set(path, data);
    }
    return result;
  });
  return documents;
}

test("a scheduled delivery replay skips only the types already recorded", async (context) => {
  const documents = mockFirestore(context);
  const { client, requests } = createFakeAnthropicClient([questions, flashcards, questions]);
  const run = (contentType, event = scheduledEvent) =>
    runGeneration({ trigger: "scheduled", scheduledEvent: event, contentType, anthropicClient: client });
  const first = await run("questions");
  assert.equal(first.status, "succeeded");
  assert.equal((await run("questions")).status, "skipped");
  assert.equal((await run("flashcards")).status, "succeeded");
  assert.equal((await run("flashcards")).status, "skipped");
  assert.equal(documents.get("generationRuns/" + first.runId).status, "succeeded");
  const next = await run("questions", { ...scheduledEvent, scheduleTime: "2026-11-02T17:00:00Z" });
  assert.equal(next.chapter, first.chapter + 1);
  assert.equal(requests.length, 3);
});

for (const change of ["expired", "replaced"]) {
  test(`a worker whose lock is ${change} cannot enqueue its results`, async (context) => {
    const documents = mockFirestore(context);
    const { client } = createFakeAnthropicClient([questions]);
    const lockPath = "locks/generation";
    const stream = client.beta.messages.stream;
    client.beta.messages.stream = (params) => {
      const lock = documents.get(lockPath);
      if (change === "expired") lock.expiresAt = Timestamp.fromMillis(Date.now() - 1);
      else lock.lockToken = "new-owner";
      return stream(params);
    };
    await assert.rejects(runGeneration({ trigger: "local", contentType: "questions", anthropicClient: client }),
      /Generation lock expired or changed owners/);
    assert.deepEqual([...documents.values()].filter((doc) => doc.status).map((doc) => doc.status), ["failed"]);
    if (change === "replaced") assert.equal(documents.get(lockPath).lockToken, "new-owner");
  });
}

test("the weekly deadline aborts a stalled questions stream and still runs flashcards once", async (context) => {
  const documents = mockFirestore(context);
  process.env.ANTHROPIC_API_KEY = "offline-test";
  const client = new Anthropic();
  const controllers = [];
  context.mock.method(AbortSignal, "timeout", (milliseconds) => {
    assert.equal(milliseconds, GENERATION_BUDGET_MS / 2);
    const controller = new AbortController();
    controllers.push(controller);
    return controller.signal;
  });
  const stream = context.mock.method(Object.getPrototypeOf(client.beta.messages), "stream", (params, { signal }) => ({
    finalMessage: async () => {
      if (params.output_config.format.schema.properties.flashcards) return flashcards;
      controllers[0].abort();
      signal.throwIfAborted();
    },
  }));
  await generateAiContent.run(scheduledEvent);
  await generateAiContent.run(scheduledEvent);
  const runs = [...documents.values()].filter((doc) => doc.contentType);
  assert.deepEqual(runs.map((run) => run.status), ["failed", "succeeded"]);
  assert.match(runs[0].errors[0], /deadline exceeded/);
  assert.equal(stream.mock.callCount(), 2);
  assert.equal([...documents.values()].filter((doc) => doc.status === "pending").length, 1);
});

test("manual dry runs have distinct IDs and never write to the queue", async (context) => {
  const documents = mockFirestore(context);
  const { client } = createFakeAnthropicClient([questions, questions]);
  const options = { trigger: "manual", contentType: "questions", anthropicClient: client, dryRun: true };
  const first = await runGeneration(options);
  const second = await runGeneration(options);
  assert.notEqual(first.runId, second.runId);
  assert.equal(first.items[0].pendingDocumentId, null);
  assert.equal(documents.size, 2);
});

test("the local runner honors uppercase dry runs and exits nonzero for partial results", async (context) => {
  const documents = mockFirestore(context);
  const originalEnvironment = process.env;
  const originalExitCode = process.exitCode;
  context.after(() => {
    process.env = originalEnvironment;
    process.exitCode = originalExitCode;
  });
  process.env = { ANTHROPIC_API_KEY: "offline-test", DRY_RUN: "TRUE", ITEM_COUNT: "2" };
  const { client } = createFakeAnthropicClient([questions]);
  context.mock.method(Object.getPrototypeOf(new Anthropic().beta.messages), "stream", client.beta.messages.stream);
  context.mock.method(defaultDb, "terminate", async () => {});
  context.mock.method(aiDb, "terminate", async () => {});
  context.mock.method(console, "log", () => {});
  await import("../scripts/generateLocally.js");
  assert.equal(process.exitCode, 1);
  assert.equal(documents.size, 1);
  const [run] = documents.values();
  assert.equal(run.dryRun, true);
  assert.equal(run.status, "partial");
});
