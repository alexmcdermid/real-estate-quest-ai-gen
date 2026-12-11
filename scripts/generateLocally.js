// Runs one generation from your machine: npm run generate:local (settings in local-generation.env, see dev.md).
// Firestore access uses your Application Default Credentials (gcloud auth application-default login).
import Anthropic from "@anthropic-ai/sdk";
import { aiDb, defaultDb } from "../src/firestore.js";
import { runGeneration } from "../src/runGeneration.js";

try {
  const { CHAPTER_OVERRIDE, ITEM_COUNT, CONTENT_TYPE, DRY_RUN } = process.env;
  const dryRun = (DRY_RUN ?? "false").toLowerCase();
  if (!["true", "false"].includes(dryRun)) throw new Error("DRY_RUN must be true or false");
  // Pass invalid numbers through to runGeneration's validation instead of defaulting on zero or NaN.
  const outcome = await runGeneration({
    trigger: "local",
    contentType: CONTENT_TYPE ?? "questions",
    chapterOverride: CHAPTER_OVERRIDE === undefined ? undefined : Number(CHAPTER_OVERRIDE),
    itemCountOverride: ITEM_COUNT === undefined ? undefined : Number(ITEM_COUNT),
    dryRun: dryRun === "true",
    anthropicClient: new Anthropic(),
  });
  console.log(JSON.stringify(outcome, null, 2));
  if (outcome.status !== "succeeded") process.exitCode = 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  // Close the Firestore clients so the process exits as soon as the run is done. A client that never connected
  // (for example because credentials are missing) fails to close with the error already printed above.
  await Promise.allSettled([defaultDb.terminate(), aiDb.terminate()]);
}
