import { setTimeout as delay } from "node:timers/promises";
import { APIConnectionError } from "@anthropic-ai/sdk";

const MAX_ATTEMPTS = 3;

// The SDK retries are disabled. Count transient failures against the same budget as invalid items.
function retryDelayMs(error, attempt) {
  const transient = error instanceof APIConnectionError || [408, 409, 429].includes(error.status) || error.status >= 500;
  if (!transient || error.headers?.get("x-should-retry") === "false") return null;
  const retryAfterMs = Number(error.headers?.get("retry-after-ms"));
  if (retryAfterMs > 0) return retryAfterMs;
  const retryAfter = error.headers?.get("retry-after");
  const requestedDelay = Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
  return requestedDelay > 0 ? requestedDelay : 1000 * 2 ** (attempt - 1);
}

/**
 * The attempt loop, for questions and flashcards alike. Each attempt asks requestBatch for the items still missing
 * (passing the ones accepted so far), validates every candidate, and keeps valid ones up to requestedItemCount.
 * Permanent request errors and timeouts end the loop without losing already accepted items.
 *
 * @param {object} options
 * @param {AbortSignal} [options.signal] - one deadline for every request and retry delay in the run
 * @param {number} options.requestedItemCount - how many valid items to collect
 * @param {string} options.itemName - the item's name in the error messages: "question" or "flashcard"
 * @param {number} options.maxAttempts - how many requests to make at most
 * @param {function} options.requestBatch - ({itemCount, acceptedItems}) => Promise<{items, model, inputTokens,
 *   outputTokens, error}>, as returned by requestClaudeBatch
 * @param {function} options.validate - (candidate, {acceptedItems}) => {valid: true, item} | {valid: false, errors}
 * @return {Promise<{acceptedItems: object[], errors: string[], model: string|null, inputTokens: number,
 *   outputTokens: number}>} each accepted item also carries the model that wrote it
 */
export async function collectValidItems({ requestedItemCount, itemName, maxAttempts = MAX_ATTEMPTS, requestBatch, validate, signal }) {
  const acceptedItems = [];
  const errors = [];
  let model = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let backoffMs = 0;

  for (let attempt = 1; attempt <= maxAttempts && acceptedItems.length < requestedItemCount; attempt++) {
    const remainingItemCount = requestedItemCount - acceptedItems.length;

    let batch;
    try {
      signal?.throwIfAborted();
      if (backoffMs) await delay(backoffMs, undefined, { signal });
      backoffMs = 0;
      batch = await requestBatch({ itemCount: remainingItemCount, acceptedItems: [...acceptedItems] });
      signal?.throwIfAborted();
    } catch (error) {
      if (signal?.aborted) {
        errors.push(`attempt ${attempt}: generation deadline exceeded`);
        break;
      }
      errors.push(`attempt ${attempt}: request failed: ${error.message}`);
      backoffMs = retryDelayMs(error, attempt);
      if (backoffMs === null) break;
      continue;
    }

    model = batch.model ?? model;
    inputTokens += batch.inputTokens ?? 0;
    outputTokens += batch.outputTokens ?? 0;

    const candidates = batch.items ?? [];
    if (batch.error) {
      errors.push(`attempt ${attempt}: ${batch.error}`);
    } else if (candidates.length < remainingItemCount) {
      errors.push(`attempt ${attempt}: received ${candidates.length} of ${remainingItemCount} requested ${itemName}s`);
    }

    for (const [candidateIndex, candidate] of candidates.entries()) {
      if (acceptedItems.length >= requestedItemCount) break;
      const validation = validate(candidate, { acceptedItems });
      if (validation.valid) {
        acceptedItems.push({ ...validation.item, model: batch.model ?? null });
      } else {
        errors.push(`attempt ${attempt}: ${itemName} ${candidateIndex + 1}: ${validation.errors.join("; ")}`);
      }
    }
  }

  return { acceptedItems, errors, model, inputTokens, outputTokens };
}
