/**
 * HTTP error helpers, lifted from the seeder's CustomerEventSimulator so the
 * suites report backend failures the same proven way.
 */
import { renewAllAuths } from '@durion-sdk/seeder';

const asRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (value !== null && typeof value === 'object') {
    return value as Record<string, unknown>;
  }
  return undefined;
};

export const isHttpStatus = (error: unknown, status: number): boolean => {
  const rec = asRecord(error);
  if (!rec) return false;
  const response = asRecord(rec['response']);
  if (!response) return false;
  return response['status'] === status;
};

export const httpStatusOf = (error: unknown): number | undefined => {
  const rec = asRecord(error);
  if (!rec) return undefined;
  const response = asRecord(rec['response']);
  if (!response) return undefined;
  const status = response['status'];
  return typeof status === 'number' ? status : undefined;
};

/**
 * Bodies already read, keyed by the response they came from.
 *
 * A `Response` body is a stream and reading it consumes it. `formatError` is
 * called more than once on the same failure by design — `retryWhileReplicating`
 * formats it on every attempt to test the text against its markers, and the
 * caller formats it again for the report — so the second read found the stream
 * spent and said `(could not read body)`.
 *
 * That is not a cosmetic loss. It is how 3,864 identical `assign-position`
 * failures in one accelerated year reported an HTTP 422 with no code and no
 * message, and why the step that was killing every job stayed invisible for
 * three runs.
 *
 * A WeakMap rather than a field on the error: nothing is mutated, and the entry
 * goes when the response does.
 */
const readBodies = new WeakMap<object, string>();

const readBody = async (response: { text?: unknown; clone?: unknown }): Promise<string | undefined> => {
  const cached = readBodies.get(response);
  if (cached !== undefined) {
    return cached;
  }
  if (typeof response.text !== 'function') {
    return undefined;
  }
  // Called as a method, on purpose. `Response.clone` is brand-checked and throws
  // "Illegal invocation" without its receiver — but only a genuinely detached
  // reference loses it: `(response.clone as T)()` keeps it, because parenthesising
  // an expression does not detach it, while `const c = response.clone; c()` does.
  // Written this way so the distinction never has to be rediscovered.
  //
  // The tests use a real Response rather than a hand-rolled fake for the same
  // reason: a plain object's clone needs no receiver and would hide any mistake
  // here.
  let body: string | undefined;
  if (typeof response.clone === 'function') {
    try {
      body = await (response as { clone(): { text(): Promise<string> } }).clone().text();
    } catch {
      body = undefined;
    }
  }

  if (body === undefined) {
    // No clone, or a body already disturbed. Reading the original is all that is
    // left; it consumes the stream, and the cache is what saves the next caller.
    try {
      body = await (response as { text(): Promise<string> }).text();
    } catch {
      return undefined;
    }
  }

  readBodies.set(response, body);
  return body;
};

/**
 * The error's response body as text, read the way {@link formatError} reads it:
 * through a clone and the shared cache, so a later formatError still sees it.
 * Undefined when the error carries no readable response.
 */
export const readErrorBody = async (error: unknown): Promise<string | undefined> => {
  const response = asRecord(error)?.['response'];
  if (response === null || typeof response !== 'object') {
    return undefined;
  }
  return readBody(response as { text?: unknown; clone?: unknown });
};

export const formatError = async (error: unknown): Promise<string> => {
  if (
    error !== null &&
    typeof error === 'object' &&
    'response' in error &&
    (error as { response: unknown }).response !== null &&
    typeof (error as { response: unknown }).response === 'object'
  ) {
    const response = (error as { response: { status?: unknown; text?: unknown; headers?: Headers } }).response;
    const status = typeof response.status === 'number' ? response.status : '?';

    // The correlation id is the only handle on a failure whose body is empty -
    // which is exactly the shape an unhandled exception takes here
    // (durion-positivity-backend#1471). Without it such a failure cannot be
    // traced to a log line at all.
    const correlationId =
      response.headers && typeof response.headers.get === 'function'
        ? (response.headers.get('x-correlation-id') ?? response.headers.get('X-Correlation-Id'))
        : undefined;
    const trace = correlationId ? ` [correlationId=${correlationId}]` : '';

    if (typeof response.text === 'function') {
      const body = await readBody(response);
      if (body === undefined) {
        return `HTTP ${status}${trace}: (could not read body)`;
      }
      return `HTTP ${status}${trace}: ${body || '(empty body)'}`;
    }
    return `HTTP ${status}${trace}`;
  }
  return error instanceof Error ? error.message : String(error);
};

/**
 * Negative-path assertion helper: awaits `promise`, fails when it resolves,
 * and when it rejects requires the HTTP status to be one of `statuses`.
 * Returns the observed status so tests can record what the backend actually
 * uses (the spec asks for the actual code, not an assumption).
 */
export async function expectHttpError(promise: Promise<unknown>, ...statuses: number[]): Promise<number> {
  let resolved: unknown;
  let errored = false;
  let caught: unknown;
  try {
    resolved = await promise;
  } catch (error) {
    errored = true;
    caught = error;
  }

  if (!errored) {
    throw new Error(
      `Expected the call to be rejected with HTTP ${statuses.join('/')} but it succeeded` +
        (resolved === undefined ? '' : ` with ${JSON.stringify(resolved).slice(0, 200)}`),
    );
  }

  const status = httpStatusOf(caught);
  if (status === undefined || !statuses.includes(status)) {
    const detail = await formatError(caught);
    throw new Error(`Expected HTTP ${statuses.join('/')} but got: ${detail}`);
  }
  return status;
}

/**
 * A per-request override that scopes a generated client call to one site by
 * adding `X-Site-Id`.
 *
 * pos-inventory applies a site's declared default staging location only to
 * site-scoped requests (`StagingLocationResolver`): without the header an
 * endpoint that has no `{siteId}` in its path - putaway generation among them -
 * falls back to the configured staging-location property, or the backend's
 * constant, whatever the site declares. The header therefore also *suppresses*
 * that configured property, so send it only when the declared default is the
 * bin you mean - see `resolveStagingLocation`. Passed as a function, not an
 * object: the generated runtime spreads
 * an object override over the request init, so `{ headers }` would replace the
 * generated headers (Content-Type included) instead of adding to them.
 */
export const withSiteScope =
  (siteId: string) =>
  async ({ init }: { init: RequestInit }): Promise<RequestInit> => {
    const headers = new Headers(init.headers);
    headers.set('X-Site-Id', siteId);
    const merged: Record<string, string> = {};
    headers.forEach((value, name) => {
      merged[name] = value;
    });
    return { headers: merged };
  };

/** The backend's ApiError body, as far as an assertion needs it. */
export interface ApiErrorBody {
  status: number;
  code?: string;
  message?: string;
  /** What the refusal names, e.g. the workorder occupying a bay or the current technician. */
  referenceId?: string;
}

/**
 * Like {@link expectHttpError}, but pins the stable ApiError code as well as the
 * status, and returns the parsed body so a test can assert what the refusal
 * names. A status alone cannot tell RESOURCE_OCCUPIED from WORKORDER_CLOSED:
 * both are 409.
 */
export async function expectApiError(promise: Promise<unknown>, status: number, code: string): Promise<ApiErrorBody> {
  let resolved: unknown;
  let errored = false;
  let caught: unknown;
  try {
    resolved = await promise;
  } catch (error) {
    errored = true;
    caught = error;
  }

  if (!errored) {
    throw new Error(
      `Expected the call to be rejected with HTTP ${status} ${code} but it succeeded` +
        (resolved === undefined ? '' : ` with ${JSON.stringify(resolved).slice(0, 200)}`),
    );
  }

  const response = asRecord(caught)?.['response'] as Response | undefined;
  let body: Record<string, unknown> = {};
  if (response && typeof response.clone === 'function') {
    try {
      // Cloned so formatError below can still read the original body.
      body = (asRecord(await response.clone().json()) ?? {}) as Record<string, unknown>;
    } catch {
      body = {};
    }
  }
  const text = (key: string): string | undefined => (typeof body[key] === 'string' ? (body[key] as string) : undefined);
  const parsed: ApiErrorBody = {
    status: httpStatusOf(caught) ?? -1,
    code: text('code'),
    message: text('message'),
    referenceId: text('referenceId'),
  };

  if (parsed.status !== status || parsed.code !== code) {
    throw new Error(`Expected HTTP ${status} ${code} but got: ${await formatError(caught)}`);
  }
  return parsed;
}

/**
 * Awaits a call that may be racing a cross-service replica.
 *
 * Several services validate references against replicas fed by Kafka rather
 * than against the owning service, so a fixture created moments earlier is not
 * yet visible: pos-shop-manager answers CUSTOMER_NOT_FOUND for a party the CRM
 * has already returned, pos-inventory answers INVALID_PO_REFERENCE for a
 * purchase order pos-order has already approved. Retries only while the error
 * body carries one of `markers`; anything else is raised at once.
 *
 * Services now say "not yet" explicitly: a 503 whose code ends in
 * `_REPLICATION_PENDING` (CRM_REPLICATION_PENDING on booking,
 * PURCHASE_ORDER_REPLICATION_PENDING on an ASN, ...) with a Retry-After header.
 * That is retried at every call site, whatever its `markers`, so a call whose
 * markers still name the older not-found codes does not fail on the newer one.
 */
const REPLICATION_PENDING = /"code":"[A-Z_]+_REPLICATION_PENDING"/;

export async function retryWhileReplicating<T>(
  attempt: () => Promise<T>,
  options: { markers: string[]; description: string; timeoutMs?: number; pollMs?: number },
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      const detail = await formatError(error);
      const pending = httpStatusOf(error) === 503 && REPLICATION_PENDING.test(detail);
      if (!pending && !options.markers.some((marker) => detail.includes(marker))) {
        // Rethrow the original, not a wrapper. A wrapper is a plain Error with
        // no `response`, so every status-aware helper downstream - isHttpStatus,
        // expectHttpError - goes blind: a role-mode negative that correctly got
        // its 403 fails with "Expected HTTP 401/403 but got: ... HTTP 403",
        // reading the status out of a string it can no longer inspect. To keep
        // the description without losing `response`, the original error's own
        // message is rewritten in place to carry it.
        if (error instanceof Error) {
          error.message = `${options.description} failed: ${detail}`;
          throw error;
        }
        throw new Error(`${options.description} failed: ${detail}`);
      }
      lastError = new Error(`${options.description} never became consistent: ${detail}`);
      if (Date.now() + pollMs >= deadline) {
        throw lastError;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

/**
 * Awaits a call and, on failure, reports the status and body instead of the
 * generated client's context-free "Response returned an error code".
 *
 * A 401 is retried once, after forcing every logged-in identity to mint a fresh
 * token. SeederAuth already renews on a schedule, but that schedule is built from
 * a clock rate measured once at login, and on an accelerated backend the margin it
 * is working with is around a second. A re-dispatched stack, a revoked token, or
 * simply a request that queued behind a slow one can land the wrong side of that
 * margin. Without the retry a single unlucky request ends a six-hour run.
 *
 * Once, and only for a 401. A second 401 after a fresh token is not a timing
 * problem — it is the identity genuinely not being allowed — and is reported as
 * itself rather than retried into a loop. A 403 is never retried: that is an
 * authorization answer, and several suites assert on it deliberately.
 */
export async function call<T>(description: string, attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (!isHttpStatus(error, 401)) {
      throw new Error(`${description} failed: ${await formatError(error)}`);
    }
    const renewed = await renewAllAuths();
    if (renewed === 0) {
      throw new Error(`${description} failed: ${await formatError(error)} (no logged-in identity to renew)`);
    }
    try {
      return await attempt();
    } catch (retryError) {
      throw new Error(
        `${description} failed after renewing ${renewed} token(s): ${await formatError(retryError)}`,
      );
    }
  }
}

/**
 * `call` for a write that names a location created moments earlier.
 *
 * pos-inventory places a location in the caller's scope through its replica of
 * the location tree, fed by Kafka about a second behind pos-location. Until the
 * new bin arrives, the gate answers 503 STORAGE_LOCATION_REPLICATION_PENDING
 * with Retry-After (durion-positivity-backend#4409). That answer is retried
 * here; every other failure, a 403 included, is raised at once, as `call`
 * raises it.
 */
export async function callWhenReplicated<T>(description: string, attempt: () => Promise<T>): Promise<T> {
  return call(description, () => retryWhileReplicating(attempt, { markers: [], description }));
}

/**
 * Every item of a paged listing, driven by the page count the backend reports.
 *
 * `totalPages`, not "stop at a short page under some bound". A loop that stops at
 * an arbitrary bound after full pages returns a truncated list as if it were the
 * whole thing, and an audit that read part of a day would pass on the strength of
 * the entries it happened to see. The bound here is a guard against a backend
 * whose page count never converges — and hitting it throws rather than returning.
 */
export async function readAllPages<T>(
  description: string,
  fetchPage: (page: number) => Promise<{ items?: T[]; totalPages?: number }>,
  maxPages = 1_000,
): Promise<T[]> {
  const all: T[] = [];
  for (let page = 0; page < maxPages; page += 1) {
    const batch = await call(`${description} (page ${page})`, () => fetchPage(page));
    all.push(...(batch.items ?? []));
    if (page + 1 >= (batch.totalPages ?? 0)) {
      return all;
    }
  }
  throw new Error(
    `${description}: still more pages after ${maxPages} — refusing to report a partial result as complete`,
  );
}
