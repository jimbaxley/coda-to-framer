declare function setTimeout(handler: (...args: unknown[]) => void, timeout?: number): unknown;

import * as coda from "@codahq/packs-sdk";
declare function setTimeout(handler: (...args: unknown[]) => void, timeout?: number): unknown;

export const pack = coda.newPack();
pack.addNetworkDomain("vercel.app");

// Require user to connect with API key for backend authentication
pack.setUserAuthentication({
  type: coda.AuthenticationType.HeaderBearerToken,
  instructionsUrl: "https://github.com/jimbaxley/coda-to-framer-node#securing-the-api-endpoint",
});

// Formula to generate a secure random API key (hex, 32 bytes)
pack.addFormula({
  name: "GenerateApiKey",
  description: "Generate a secure random API key (32 bytes, hex)",
  parameters: [],
  resultType: coda.ValueType.String,
  execute: async () => {
    // Use crypto if available, else fallback to Math.random (less secure)
    const webCrypto = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto;
    if (webCrypto && typeof webCrypto.getRandomValues === "function") {
      const arr = new Uint8Array(32);
      webCrypto.getRandomValues(arr);
      return Array.from(arr).map(b => b.toString(16).padStart(2, "0")).join("");
    } else {
      // Fallback for environments without crypto
      let key = "";
      for (let i = 0; i < 32; i++) {
        key += Math.floor(Math.random() * 256).toString(16).padStart(2, "0");
      }
      return key;
    }
  },
});

pack.addFormula({
  name: "GetColumnIds",
  description: "Fetch all column IDs for a Coda table from the worker. Store the result in your config table and pass it to SyncTableToFramer to skip per-sync column resolution.",
  isAction: true,
  parameters: [
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "workerUrl",
      description: "Worker base URL (e.g., https://coda-to-framer-node.vercel.app)",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "tableIdOrName",
      description: "Coda table name or ID to resolve column IDs for",
    }),
  ],
  resultType: coda.ValueType.String,
  execute: async ([workerUrl, tableIdOrName], context) => {
    const docId = context.invocationLocation?.docId;
    if (!docId) {
      throw new coda.UserVisibleError("Could not determine document ID");
    }

    let base = String(workerUrl || "").trim();
    base = base.replace(/\/+$/, "");
    if (base.endsWith("/api/sync")) {
      base = base.slice(0, -"/api/sync".length);
    }
    const url = `${base}/api/columns?docId=${encodeURIComponent(docId)}&tableIdOrName=${encodeURIComponent(tableIdOrName)}`;

    const response = await context.fetcher.fetch({
      method: "GET",
      url,
    });

    if (!response.status || response.status >= 400) {
      const msg = response.body?.message || response.body?.error || "Unknown error";
      throw new coda.UserVisibleError(`Failed to fetch column IDs: ${msg}`);
    }

    const columnIdString = response.body?.columnIdString || "";
    if (!columnIdString) {
      throw new coda.UserVisibleError(`No columns found for table: ${tableIdOrName}`);
    }

    // Prefix with the resolved base table ID so the worker can skip table resolution too.
    const tableId = response.body?.tableId || "";
    return tableId ? `${tableId}|${columnIdString}` : columnIdString;
  },
});

type WorkerResponse = {
  accepted?: boolean;
  deduped?: boolean;
  jobId?: string;
  requestId?: string;
  status?: string;
  success?: boolean;
  message?: string;
  published?: boolean;
  deploymentId?: string;
};

type JobEvent = {
  at?: string;
  level?: string;
  stage?: string;
  message?: string;
  details?: Record<string, unknown>;
};

type SyncJob = {
  jobId?: string;
  requestId?: string;
  idempotencyKey?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  startedAt?: string;
  completedAt?: string;
  result?: {
    success?: boolean;
    published?: boolean;
    deploymentId?: string;
    itemsAdded?: number;
    itemsRemoved?: number;
    message?: string;
  } | null;
  error?: string | null;
  payload?: {
    action?: string;
    docId?: string;
    tableIdOrName?: string;
    rowId?: string;
    collectionName?: string;
    publish?: boolean;
  };
  events?: JobEvent[];
};

function createRequestId() {
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function makeIdempotencyKey(requestId: string) {
  return `idem_${requestId}`;
}

function makeRowIdempotencyKey(docId: string, tableIdOrName: string, rowId: string) {
  return `row-${docId}-${tableIdOrName}-${rowId}`;
}

function isRetryableStatus(status: number) {
  return status === 408 || status === 429 || status >= 500;
}

// Removed wait function; Coda runtime does not support setTimeout.

function extractJobId(text: string) {
  const match = text.match(/job:\s*([a-zA-Z0-9-]+)/i);
  return match?.[1] || "";
}

function isSyncTerminalStatus(text: string) {
  const normalized = String(text || "").trim().toLowerCase();
  if (!normalized) {
    return false;
  }

  if (normalized.includes("⏳") || normalized.includes("queued") || normalized.includes("running") || normalized.includes("delayed")) {
    return false;
  }

  if (normalized.includes("✅") || normalized.includes("❌") || normalized.includes("failed") || normalized.includes("complete") || normalized.includes("published") || normalized.includes("succeeded")) {
    return true;
  }

  return false;
}

function normalizeSyncStatus(text: string) {
  const normalized = String(text || "").trim().toLowerCase();
  if (!normalized) {
    return "unknown";
  }

  if (normalized.includes("failed") || normalized.includes("❌")) {
    return "failed";
  }

  if (
    normalized.includes("published")
    || normalized.includes("succeeded")
    || normalized.includes("complete")
    || normalized.includes("✅")
  ) {
    return "succeeded";
  }

  if (normalized.includes("running") || normalized.includes("delayed")) {
    return "running";
  }

  if (normalized.includes("queued") || normalized.includes("pending") || normalized.includes("⏳")) {
    return "pending";
  }

  return "unknown";
}

function normalizeCallbackColumnName(value: unknown) {
  const text = String(value || "").trim();
  if (!text) return "";
  const directBracket = text.match(/^thisRow\.\[([^\]]+)\]$/i);
  if (directBracket?.[1]) {
    return directBracket[1].trim();
  }
  const directDot = text.match(/^thisRow\.([A-Za-z0-9 _-]+)$/i);
  if (directDot?.[1]) {
    return directDot[1].trim();
  }
  return text;
}

function extractCodaIdFromText(value: string) {
  const text = String(value || "").trim();
  if (!text) return "";

  const rowMatch = text.match(/(?:\/rows\/|\b)(i-[A-Za-z0-9_-]+)\b/);
  if (rowMatch?.[1]) return rowMatch[1];

  const tableMatch = text.match(/\b(grid-[A-Za-z0-9_-]+)\b/);
  if (tableMatch?.[1]) return tableMatch[1];

  const columnMatch = text.match(/\b(c-[A-Za-z0-9_-]+)\b/);
  if (columnMatch?.[1]) return columnMatch[1];

  return "";
}

function coerceReferenceString(
  value: unknown,
  preferredKeys: string[] = [],
  options: {
    includeRowId?: boolean;
    traverseArrayItems?: boolean;
  } = {},
): string {
  const includeRowId = options.includeRowId !== false;
  const traverseArrayItems = options.traverseArrayItems !== false;

  if (value === null || value === undefined) return "";

  if (Array.isArray(value)) {
    const arrayText = String(value).trim();
    if (arrayText && !looksLikeUnknownObjectText(arrayText)) {
      const extracted = extractCodaIdFromText(arrayText);
      if (extracted && (includeRowId || !/^i-/.test(extracted))) {
        return extracted;
      }
      if (!arrayText.includes("[object Object]") && !arrayText.includes("[unknown object]")) {
        return arrayText;
      }
    }

    if (!traverseArrayItems) {
      return "";
    }

    for (const item of value) {
      const normalized = coerceReferenceString(item, preferredKeys, options);
      if (normalized) return normalized;
    }
    return "";
  }

  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const genericKeys = [
      "tableId",
      "tableName",
      "table",
      "columnId",
      "id",
      "name",
      "displayValue",
      "value",
      "href",
      "browserLink",
      "link",
      "url",
    ];
    if (includeRowId) {
      genericKeys.unshift("rowId");
    }
    const keys = [...preferredKeys, ...genericKeys];
    for (const key of keys) {
      if (key in obj) {
        const normalized = coerceReferenceString(obj[key], preferredKeys, options);
        if (normalized) return normalized;
      }
    }

    for (const nested of Object.values(obj)) {
      const normalized = coerceReferenceString(nested, preferredKeys, options);
      if (normalized) return normalized;
    }

    return "";
  }

  const text = String(value).trim();
  const extracted = extractCodaIdFromText(text);
  if (extracted && (includeRowId || !/^i-/.test(extracted))) {
    return extracted;
  }
  return text;
}

function looksLikeSyncStatusText(value: string) {
  const text = String(value || "").trim();
  if (!text) return false;
  const lower = text.toLowerCase();
  return (
    lower.includes("job:")
    || lower.startsWith("sync ")
    || text.includes("⏳")
    || text.includes("✅")
    || text.includes("❌")
  );
}

function looksLikeUnknownObjectText(value: string) {
  const text = String(value || "").trim().toLowerCase();
  if (!text) return false;
  return text.includes("[unknown object]") || text === "[object object]";
}

function isLikelyUrl(value: string) {
  return /^https?:\/\//i.test(String(value || "").trim());
}

function looksLikeCodaRowUrl(value: string) {
  const text = String(value || "").trim();
  return /coda\.io\/d\/.+\/rows\//i.test(text) || /\/rows\/i-[A-Za-z0-9_-]+/i.test(text);
}

function normalizeCallbackTableNameOrId(value: unknown, fallback = "") {
  const text = coerceReferenceString(
    value,
    ["tableId", "tableName", "table", "id", "name", "displayValue", "value"],
    {
      includeRowId: false,
      traverseArrayItems: false,
    },
  ) || coerceReferenceString(
    value,
    ["tableId", "tableName", "table", "id", "name", "displayValue", "value"],
    {
      includeRowId: false,
      traverseArrayItems: true,
    },
  );
  if (!text || looksLikeSyncStatusText(text) || looksLikeUnknownObjectText(text)) {
    return fallback;
  }
  if (/^i-[A-Za-z0-9_-]+$/.test(text)) {
    return fallback;
  }
  const bracketed = text.match(/^\[([^\]]+)\]$/);
  if (bracketed?.[1]) {
    return bracketed[1].trim();
  }
  return text;
}

function normalizeCallbackRowSelector(value: unknown) {
  const text = coerceReferenceString(value, ["rowId", "id", "name", "displayValue", "value", "url"]);
  if (!text || looksLikeSyncStatusText(text) || looksLikeUnknownObjectText(text)) {
    return "";
  }
  if (isLikelyUrl(text) && !looksLikeCodaRowUrl(text)) {
    return "";
  }
  return text;
}

function normalizeCallbackColumnNameOrId(value: unknown, fallback = "") {
  const text = normalizeCallbackColumnName(
    coerceReferenceString(value, ["columnId", "id", "name", "displayValue", "value"]),
  );
  if (!text || looksLikeSyncStatusText(text) || looksLikeUnknownObjectText(text)) {
    return fallback;
  }
  // If caller passed a raw UUID-like identifier (frontend/internal id),
  // treat it as invalid for server-side column resolution so we fall back
  // to the default column name (e.g. "Status" or "Response").
  if (/^[0-9a-fA-F]{8}-[0-9a-fA-F\-]{25,}$/.test(text)) {
    return fallback;
  }
  return text;
}

function looksLikeSourceStatusColumn(value: unknown) {
  const normalized = String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  return normalized === "serverstatus" || normalized === "syncstatus";
}

async function runSyncRequest(
  workerUrl: string,
  payload: Record<string, unknown>,
  context: coda.ExecutionContext,
): Promise<WorkerResponse> {
  const maxAttempts = 3;
  const baseDelayMs = 500;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await context.fetcher.fetch({
        method: "POST",
        url: workerUrl,
        cacheTtlSecs: 0,
        body: JSON.stringify(payload),
        headers: {
          "Content-Type": "application/json",
        },
      });

      const result = (response.body ?? {}) as WorkerResponse;
      if (response.status >= 400) {
        throw new coda.UserVisibleError(result.message || `Request failed (${response.status})`);
      }

      return result;
    } catch (error) {
      if (error instanceof coda.UserVisibleError) {
        throw error;
      }
      lastError = error;
      break;
    }
  }

  const message = lastError instanceof Error ? lastError.message : String(lastError || "Unknown error");
  throw new coda.UserVisibleError(`Sync failed: ${message}`);
}

async function getSyncStatus(
  workerUrl: string,
  jobId: string,
  context: coda.ExecutionContext,
): Promise<string> {
  try {
    const response = await context.fetcher.fetch({
      method: "GET",
      url: `${workerUrl}?jobId=${encodeURIComponent(jobId)}`,
      cacheTtlSecs: 0,
    });

    if (response.status >= 400) {
      const message = (response.body as { message?: string } | undefined)?.message;
      throw new coda.UserVisibleError(message || `Status request failed (${response.status})`);
    }

    const body = (response.body ?? {}) as {
      success?: boolean;
      job?: {
        status?: string;
        result?: {
          message?: string;
        };
      };
    };

    const status = body.job?.status || "unknown";
    const terminalMessage = body.job?.result?.message;
    if (status === "failed") {
      return terminalMessage || `Sync ❌ Failed (job: ${jobId})`;
    }
    if (status === "succeeded" || status === "published") {
      return terminalMessage || `Sync ✅ Complete (job: ${jobId})`;
    }

    return `Sync ⏳ ${status} (job: ${jobId})`;
  } catch (error) {
    if (error instanceof coda.UserVisibleError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new coda.UserVisibleError(`Status check failed: ${message}`);
  }
}

async function getSyncLogPage(
  workerUrl: string,
  limit: number,
  continuation: coda.Continuation | undefined,
  context: coda.ExecutionContext,
): Promise<coda.GenericSyncFormulaResult> {
  const cursor = String(continuation?.cursor || "0");
  const response = await context.fetcher.fetch({
    method: "GET",
    url: `${workerUrl}?mode=list&limit=${encodeURIComponent(String(limit))}&cursor=${encodeURIComponent(cursor)}`,
    cacheTtlSecs: 0,
  });

  if (response.status >= 400) {
    const message = (response.body as { message?: string } | undefined)?.message;
    throw new coda.UserVisibleError(message || `Sync log request failed (${response.status})`);
  }

  const body = (response.body ?? {}) as {
    jobs?: SyncJob[];
    continuation?: {
      cursor?: string;
    } | null;
  };

  const rows = (body.jobs || []).map((job) => {
    const latestEvent = Array.isArray(job.events) && job.events.length > 0
      ? job.events[job.events.length - 1]
      : undefined;
    return {
      id: job.jobId || "",
      jobId: job.jobId || "",
      requestId: job.requestId || "",
      status: job.status || "unknown",
      action: job.payload?.action || "sync",
      sourceTable: String(job.payload?.tableIdOrName || ""),
      collectionName: String(job.payload?.collectionName || ""),
      publishRequested: Boolean(job.payload?.publish),
      success: Boolean(job.result?.success),
      published: Boolean(job.result?.published),
      deploymentId: job.result?.deploymentId || "",
      itemsAdded: Number(job.result?.itemsAdded || 0),
      itemsRemoved: Number(job.result?.itemsRemoved || 0),
      message: job.result?.message || "",
      error: job.error || "",
      latestStage: latestEvent?.stage || "",
      latestEvent: latestEvent?.message || "",
      createdAt: job.createdAt || "",
      startedAt: job.startedAt || "",
      completedAt: job.completedAt || "",
      updatedAt: job.updatedAt || "",
    };
  });

  return {
    result: rows,
    continuation: body.continuation?.cursor
      ? { cursor: body.continuation.cursor }
      : undefined,
  };
}

pack.addSyncTable({
  name: "FramerSyncLog",
  identityName: "FramerSyncJob",
  description: "Sync recent Framer sync jobs from the worker endpoint",
  schema: coda.makeObjectSchema({
    properties: {
      id: { type: coda.ValueType.String, required: true },
      jobId: { type: coda.ValueType.String },
      requestId: { type: coda.ValueType.String },
      status: { type: coda.ValueType.String },
      action: { type: coda.ValueType.String },
      sourceTable: { type: coda.ValueType.String },
      collectionName: { type: coda.ValueType.String },
      publishRequested: { type: coda.ValueType.Boolean },
      success: { type: coda.ValueType.Boolean },
      published: { type: coda.ValueType.Boolean },
      deploymentId: { type: coda.ValueType.String },
      itemsAdded: { type: coda.ValueType.Number },
      itemsRemoved: { type: coda.ValueType.Number },
      message: { type: coda.ValueType.String },
      error: { type: coda.ValueType.String },
      latestStage: { type: coda.ValueType.String },
      latestEvent: { type: coda.ValueType.String },
      createdAt: { type: coda.ValueType.String, codaType: coda.ValueHintType.DateTime },
      startedAt: { type: coda.ValueType.String, codaType: coda.ValueHintType.DateTime },
      completedAt: { type: coda.ValueType.String, codaType: coda.ValueHintType.DateTime },
      updatedAt: { type: coda.ValueType.String, codaType: coda.ValueHintType.DateTime },
    },
    idProperty: "id",
    displayProperty: "jobId",
  }),
  formula: {
    name: "SyncFramerSyncLog",
    description: "Sync recent jobs from the async worker endpoint",
    parameters: [
      coda.makeParameter({
        type: coda.ParameterType.String,
        name: "workerUrl",
        description: "Sync endpoint URL (e.g., https://coda-to-framer-node.vercel.app/api/sync)",
      }),
      coda.makeParameter({
        type: coda.ParameterType.Number,
        name: "pageSize",
        description: "Rows per page (default 50, max 200)",
        optional: true,
      }),
    ],
    execute: async ([workerUrl, pageSize], context) => {
      const limit = Math.max(1, Math.min(200, Number(pageSize || 50)));
      return getSyncLogPage(workerUrl, limit, context.sync.continuation, context);
    },
  },
});

// new: table for listing Framer collections
pack.addSyncTable({
  name: "FramerCollections",
  identityName: "FramerCollection",
  description: "List all managed Collections in a Framer project through the worker",
  schema: coda.makeObjectSchema({
    idProperty: "id",
    displayProperty: "name",
    properties: {
      id: { type: coda.ValueType.String, required: true },
      name: { type: coda.ValueType.String },
      // raw `fields` array from Framer; item schema left unspecified so users can open details
      fields: { type: coda.ValueType.Array, items: { type: coda.ValueType.Object, properties: {} } },
      raw: { type: coda.ValueType.Object, properties: {} },
    },
  }),
  formula: {
    name: "ListFramerCollections",
    description: "Retrieve all collections from a Framer project (worker must support /api/collections)",
    parameters: [
      coda.makeParameter({
        type: coda.ParameterType.String,
        name: "workerUrl",
        description: "Sync endpoint URL (e.g., https://coda-to-framer-node.vercel.app)",
      }),
      coda.makeParameter({
        type: coda.ParameterType.String,
        name: "framerProjectUrl",
        description: "Framer project URL (e.g., https://framer.com/projects/abc123)",
      }),
    ],
    execute: async ([workerUrl, projectUrl], context) => {
      // normalize workerUrl: strip trailing slashes and remove /api/sync
      let base = String(workerUrl || "").trim();
      base = base.replace(/\/+$/, "");
      if (base.endsWith("/api/sync")) {
        base = base.slice(0, -"/api/sync".length);
      }
      const url = `${base}/api/collections?projectUrl=${encodeURIComponent(
        projectUrl || "",
      )}`;
      // add caching to avoid duplicate network requests during sync
      const response = await context.fetcher.fetch({ method: "GET", url, cacheTtlSecs: 300 });
      // some versions of the fetcher return ok===undefined even on 200,
      // which leads to spurious errors like "200 undefined". guard only on
      // an actual error status.
      if (response.status >= 400) {
        throw new Error(`Failed to fetch collections: ${response.status}`);
      }
      // fetcher returns already-parsed body property
      const body = (response.body ?? {}) as { collections?: any[] };
      const cols = Array.isArray(body.collections) ? body.collections : [];
      // map to table rows, dropping any entry missing a usable id
      const rows = cols
        .map((c) => ({
          id: String(c?.id || "").trim(),
          name: String(c?.name || ""),
          slug: String(c?.slug || ""),
          readonly: Boolean(c?.readonly),
          managedBy: String(c?.managedBy || ""),
          createdAt: String(c?.createdAt || ""),
          updatedAt: String(c?.updatedAt || ""),
          fields: Array.isArray(c?.fields) ? c.fields : [],
          raw: c,
        }))
        .filter((r) => r.id);
      // explicit continuation field (none)
      return { result: rows, continuation: undefined };
    },
  },
});

// --- Top-level function, not inside formula ---
async function runSyncAsync(
  workerUrl: string,
  syncPayload: Record<string, unknown>,
  context: coda.ExecutionContext,
): Promise<string> {
  const syncResult = await runSyncRequest(workerUrl, syncPayload, context);
  return syncResult.message || syncResult.jobId || '';
}

pack.addFormula({
  name: "SyncTableToFramer",
  description: "Sync a Coda table to a Framer collection and return status message",
  isAction: true,
     parameters: [
       // Required parameters first
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "workerUrl",
         description:
           "Sync endpoint URL (e.g., https://coda-to-framer-node.vercel.app/api/sync)",
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "framerProjectUrl",
         description: "Framer project URL (e.g., https://framer.com/projects/abc123)",
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "tableIdOrName",
         description:
           "Coda table ID or name (e.g., grid-abc123 or table name in quotes)",
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "collectionName",
         description: "Name for the Framer collection (will be created if it doesn't exist)",
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "slugFieldId",
         description: "Column name or ID to use as the slug field (e.g., Short Name or c-abc123)",
       }),
       // Optional parameters after all required
       coda.makeParameter({
         type: coda.ParameterType.Number,
         name: "rowLimit",
         description: "Maximum number of rows to sync (default: 100, max: 500)",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.Boolean,
         name: "publish",
         description: "Publish and deploy the Framer project after successful sync",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.Boolean,
         name: "deleteMissing",
         description:
           "When true, remove Framer collection items not present in the current Coda table snapshot",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.Number,
         name: "initialDelayMs",
         description: "Delay before backend extract to allow Coda UI edits to become API-visible",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "responseColumn",
         description: "Column reference where the sync response will be written (e.g., thisRow.Response)",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "logTableIdOrName",
         description: "Optional Coda log table ID/name for backend callback writes",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "logRowId",
         description: "Optional row ID or selector value in the callback table",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "statusColumnId",
         description: "Optional status column name or ID used by backend callback",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "messageColumnId",
         description: "Optional detailed message column ID for backend callback",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "sourceStatusColumnId",
         description: "Optional source-row status column ID to mirror job state",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "linkedCollectionName",
         description: "Name of a Framer collection to link reference fields to (e.g. \"Products\")",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.Boolean,
         name: "bypassConvex",
         description: "When true, skip the Convex staging area and sync directly to Framer",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "freshnessColumnIdOrName",
         description: "Optional column name or ID to use as a full-table freshness check before syncing",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "freshnessMode",
         description: "Full-table freshness mode for the column: nonblank, any-nonblank, or stable",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.Number,
         name: "freshnessMaxAttempts",
         description: "Maximum Coda API freshness checks before failing (default 5)",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.Number,
         name: "freshnessDelayMs",
         description: "Delay between freshness checks in milliseconds (default 1500)",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "columnIds",
         description: "Pre-resolved column ID string from GetColumnIds (e.g. \"Slug:c-abc,Graphic:c-xyz\"). Skips per-sync column resolution for faster syncs.",
         optional: true,
       }),
       coda.makeParameter({
         type: coda.ParameterType.String,
         name: "callbackColumnIds",
         description: "Pre-resolved column ID string from GetColumnIds for the log/callback table. Skips post-sync callback column resolution.",
         optional: true,
       }),
     ],
  resultType: coda.ValueType.String,
  execute: async (
    [
      workerUrl,
      framerProjectUrl,
      tableIdOrName,
      collectionName,
      slugFieldId,
      rowLimit,
      publish,
      deleteMissing,
      initialDelayMs,
      responseColumn,
      logTableIdOrName,
      logRowId,
      statusColumnId,
      messageColumnId,
      sourceStatusColumnId,
      linkedCollectionName,
      bypassConvex,
      freshnessColumnIdOrName,
      freshnessMode,
      freshnessMaxAttempts,
      freshnessDelayMs,
      columnIds,
      callbackColumnIds,
    ],
    context,
  ) => {
    const docId = context.invocationLocation?.docId;
    const invocationLocation = context.invocationLocation as unknown as { rowId?: string; tableId?: string } | undefined;
    const invocationRowId = invocationLocation?.rowId || "";

    if (!docId) {
      throw new coda.UserVisibleError("Could not determine document ID");
    }

    const requestId = createRequestId();
    const hasExplicitCallbackTable = Boolean(logTableIdOrName);
    const callbackTableInput = hasExplicitCallbackTable
      ? String(logTableIdOrName || "").trim()
      : "";
    const callbackTableName = hasExplicitCallbackTable
      ? normalizeCallbackTableNameOrId(logTableIdOrName, "")
      : "FramerSync";
    const explicitLogRowSelector = logRowId || invocationRowId || requestId;
    const callbackRowSelector = normalizeCallbackRowSelector(
      hasExplicitCallbackTable ? explicitLogRowSelector : (logRowId || invocationRowId || tableIdOrName),
    );
    const defaultStatusColumn = "Server Status";
    const requestedStatusColumn = normalizeCallbackColumnNameOrId(statusColumnId);
    const fallbackStatusColumn = logTableIdOrName
      ? defaultStatusColumn
      : normalizeCallbackColumnNameOrId(responseColumn || defaultStatusColumn, defaultStatusColumn);
    const resolvedStatusColumn = requestedStatusColumn || fallbackStatusColumn || defaultStatusColumn;
    const resolvedSourceStatusColumn = normalizeCallbackColumnNameOrId(sourceStatusColumnId);
    const normalizedStatusRow = callbackRowSelector;
    const callbackTargetTable = callbackTableName || (hasExplicitCallbackTable ? "" : "FramerSync");
    const hasCallbackIntent = Boolean(
      callbackTargetTable
      && (
        logTableIdOrName
        || logRowId
        || statusColumnId
        || responseColumn
        || messageColumnId
        || sourceStatusColumnId
        || normalizedStatusRow
      )
    );
    const callbackPayload = hasCallbackIntent
      ? {
        statusDocId: docId,
        statusTableIdOrName: callbackTargetTable,
        statusTableInput: callbackTableInput,
        statusRow: normalizedStatusRow,
        statusRowSelector: normalizedStatusRow,
        statusColumn: resolvedStatusColumn,
        statusColumnNameOrId: resolvedStatusColumn,
        statusSlugField: hasExplicitCallbackTable ? "Request id" : "Table Name",
        messageColumnId: normalizeCallbackColumnNameOrId(messageColumnId),
        sourceStatusColumnId: resolvedSourceStatusColumn,
        statusSlugFieldId: hasExplicitCallbackTable ? "Request id" : "Table Name",
        statusOnly: true,
      }
      : undefined;

    const normalizedLinkedCollectionName = String(linkedCollectionName || "").trim();
    const normalizedFreshnessColumn = String(freshnessColumnIdOrName || "").trim();
    const normalizedColumnIds = String(columnIds || "").trim();
    const normalizedCallbackColumnIds = String(callbackColumnIds || "").trim();
    const payload = {
      requestId,
      idempotencyKey: makeIdempotencyKey(requestId),
      docId,
      tableIdOrName,
      framerProjectUrl,
      collectionName,
      slugFieldId,
      rowLimit: rowLimit || 100,
      publish: Boolean(publish),
      deleteMissing: Boolean(deleteMissing),
      initialDelayMs: typeof initialDelayMs === "number" ? initialDelayMs : undefined,
      action: "sync",
      bypassConvex: Boolean(bypassConvex),
      freshness: normalizedFreshnessColumn
        ? {
          columnIdOrName: normalizedFreshnessColumn,
          mode: String(freshnessMode || "nonblank").trim(),
          maxAttempts: typeof freshnessMaxAttempts === "number" ? freshnessMaxAttempts : undefined,
          delayMs: typeof freshnessDelayMs === "number" ? freshnessDelayMs : undefined,
        }
        : undefined,
      ...(normalizedLinkedCollectionName ? { linkedCollectionName: normalizedLinkedCollectionName } : {}),
      ...(normalizedColumnIds ? { columnIds: normalizedColumnIds } : {}),
      ...(normalizedCallbackColumnIds ? { callbackColumnIds: normalizedCallbackColumnIds } : {}),
      ...(callbackPayload ? { callback: callbackPayload } : {}),
    };

    return runSyncAsync(workerUrl, payload, context);
  },
});

pack.addFormula({
  name: "SyncRowToFramer",
  description: "Sync one Coda row to a Framer collection and return status message",
  isAction: true,
  parameters: [
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "workerUrl",
      description:
        "Sync endpoint URL (e.g., https://coda-to-framer-node.vercel.app/api/sync)",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "framerProjectUrl",
      description: "Framer project URL (e.g., https://framer.com/projects/abc123)",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "tableIdOrName",
      description:
        "Coda table ID or name (e.g., grid-abc123 or table name in quotes)",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "collectionName",
      description: "Name for the Framer collection (will be created if it doesn't exist)",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "slugFieldId",
      description: "Column name or ID to use as the slug field (e.g., Short Name or c-abc123)",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "rowId",
      description:
        "Row selector to sync: API row ID (i-abc123) or unique slug value from the slug field",
    }),
    coda.makeParameter({
      type: coda.ParameterType.Boolean,
      name: "publish",
      description: "Publish and deploy the Framer project after successful sync",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.Number,
      name: "initialDelayMs",
      description: "Delay before backend extract to allow Coda UI edits to become API-visible",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "logTableIdOrName",
      description: "Optional Coda log table ID/name for backend callback writes",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "logRowId",
      description: "Optional row ID or selector value in the callback table",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "statusColumnId",
      description: "Optional status column name or ID used by backend callback",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "messageColumnId",
      description: "Optional detailed message column ID for backend callback",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "sourceStatusColumnId",
      description: "Optional source-row status column ID to mirror job state",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.Boolean,
      name: "bypassConvex",
      description: "When true, skip the Convex staging area and sync directly to Framer",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "freshnessColumnIdOrName",
      description: "Optional column name or ID whose Coda API value must match freshnessExpectedValue before syncing",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "freshnessExpectedValue",
      description: "Expected current value for the freshness column, usually from thisRow",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.Number,
      name: "freshnessMaxAttempts",
      description: "Maximum Coda API freshness checks before failing (default 5)",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.Number,
      name: "freshnessDelayMs",
      description: "Delay between freshness checks in milliseconds (default 1500)",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "columnIds",
      description: "Pre-resolved column ID string from GetColumnIds. Skips per-sync column resolution for faster syncs.",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "callbackColumnIds",
      description: "Pre-resolved column ID string from GetColumnIds for the log/callback table.",
      optional: true,
    }),
  ],
  resultType: coda.ValueType.String,
  execute: async (
    [
      workerUrl,
      framerProjectUrl,
      tableIdOrName,
      collectionName,
      slugFieldId,
      rowId,
      publish,
      initialDelayMs,
      logTableIdOrName,
      logRowId,
      statusColumnId,
      messageColumnId,
      sourceStatusColumnId,
      bypassConvex,
      freshnessColumnIdOrName,
      freshnessExpectedValue,
      freshnessMaxAttempts,
      freshnessDelayMs,
      columnIds,
      callbackColumnIds,
    ],
    context,
  ) => {
    const docId = context.invocationLocation?.docId;
    const invocationRowId = (context.invocationLocation as unknown as { rowId?: string } | undefined)?.rowId || "";

    if (!docId) {
      throw new coda.UserVisibleError("Could not determine document ID");
    }

    const requestId = createRequestId();
    const hasExplicitCallbackTable = Boolean(logTableIdOrName);
    const callbackTableInput = hasExplicitCallbackTable
      ? String(logTableIdOrName || "").trim()
      : "";
    const callbackTableName = hasExplicitCallbackTable
      ? normalizeCallbackTableNameOrId(logTableIdOrName, "")
      : normalizeCallbackTableNameOrId(tableIdOrName, String(tableIdOrName));
    const explicitLogRowSelector = String(logRowId || "").trim() === String(rowId || "").trim()
      ? requestId
      : (logRowId || requestId);
    const callbackRowSelector = normalizeCallbackRowSelector(
      hasExplicitCallbackTable ? explicitLogRowSelector : (logRowId || invocationRowId || rowId),
    );
    const defaultStatusColumn = logTableIdOrName ? "Status" : "Response";
    const requestedStatusColumn = normalizeCallbackColumnNameOrId(statusColumnId);
    const requestedSourceStatusColumn = hasExplicitCallbackTable && looksLikeSourceStatusColumn(requestedStatusColumn)
      ? requestedStatusColumn
      : "";
    const resolvedStatusColumn = requestedSourceStatusColumn
      ? defaultStatusColumn
      : (requestedStatusColumn || defaultStatusColumn);
    const resolvedSourceStatusColumn = normalizeCallbackColumnNameOrId(
      sourceStatusColumnId || requestedSourceStatusColumn || (hasExplicitCallbackTable ? "Server Status" : ""),
    );
    const statusSlugField = hasExplicitCallbackTable ? "Request id" : slugFieldId;
    const resolvedStatusRow = callbackRowSelector;
    const hasCallbackIntent = Boolean(
      logTableIdOrName
      || logRowId
      || statusColumnId
      || messageColumnId
      || sourceStatusColumnId,
    );
    const callbackPayload = hasCallbackIntent
      ? {
        statusDocId: docId,
        statusTableIdOrName: callbackTableName || (hasExplicitCallbackTable ? "" : tableIdOrName),
        statusTableInput: callbackTableInput,
        statusRow: resolvedStatusRow,
        statusRowSelector: resolvedStatusRow,
        statusColumn: resolvedStatusColumn,
        statusColumnNameOrId: resolvedStatusColumn,
        statusSlugField,
        messageColumnId: normalizeCallbackColumnNameOrId(messageColumnId),
        sourceStatusColumnId: resolvedSourceStatusColumn,
        statusSlugFieldId: statusSlugField,
      }
      : undefined;

    // Prefer the i- API row ID from invocation context — lets the worker skip
    // a full table scan and fetch the single row directly.
    const resolvedRowId = invocationRowId || rowId;

    const normalizedColumnIds = String(columnIds || "").trim();
    const normalizedCallbackColumnIds = String(callbackColumnIds || "").trim();
    const payload = {
      requestId,
      idempotencyKey: makeRowIdempotencyKey(docId, String(tableIdOrName), String(rowId)),
      docId,
      tableIdOrName,
      framerProjectUrl,
      collectionName,
      slugFieldId,
      rowId: resolvedRowId,
      publish: Boolean(publish),
      initialDelayMs: typeof initialDelayMs === "number" ? initialDelayMs : 1200,
      action: "rowSync",
      bypassConvex: Boolean(bypassConvex),
      freshness: String(freshnessColumnIdOrName || "").trim()
        ? {
          columnIdOrName: String(freshnessColumnIdOrName || "").trim(),
          expectedValue: String(freshnessExpectedValue ?? ""),
          maxAttempts: typeof freshnessMaxAttempts === "number" ? freshnessMaxAttempts : undefined,
          delayMs: typeof freshnessDelayMs === "number" ? freshnessDelayMs : undefined,
        }
        : undefined,
      ...(normalizedColumnIds ? { columnIds: normalizedColumnIds } : {}),
      ...(normalizedCallbackColumnIds ? { callbackColumnIds: normalizedCallbackColumnIds } : {}),
      ...(callbackPayload ? { callback: callbackPayload } : {}),
    };

    return runSyncAsync(workerUrl, payload, context);
  },
});

pack.addFormula({
  name: "DeleteRowFromFramer",
  description: "Remove a single item from a Framer collection by slug and write status back to the row",
  isAction: true,
  parameters: [
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "workerUrl",
      description: "Sync endpoint URL (e.g., https://coda-to-framer-node.vercel.app/api/sync)",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "framerProjectUrl",
      description: "Framer project URL",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "tableIdOrName",
      description: "Coda table ID or name",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "collectionName",
      description: "Name of the Framer collection to remove the item from",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "slugFieldId",
      description: "Column name or ID used as the slug field (e.g., Short Name or c-abc123)",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "rowId",
      description: "Slug value of the row to remove (e.g., thisRow.[Short Name])",
    }),
    coda.makeParameter({
      type: coda.ParameterType.Boolean,
      name: "publish",
      description: "Publish and deploy the Framer project after removing the item",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.Number,
      name: "initialDelayMs",
      description: "Delay before processing to allow Coda edits to become API-visible",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "statusColumnId",
      description: "Column name to write the result status back to (default: Server Status)",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "logTableIdOrName",
      description: "Optional Coda log table ID/name for backend callback writes",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "logRowId",
      description: "Optional row ID or selector value in the callback table",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "messageColumnId",
      description: "Optional detailed message column ID for backend callback",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "sourceStatusColumnId",
      description: "Optional source-row status column ID to mirror job state",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.Boolean,
      name: "bypassConvex",
      description: "When true, skip the Convex staging area and sync directly to Framer",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "columnIds",
      description: "Pre-resolved column ID string from GetColumnIds. Skips per-sync column resolution for faster syncs.",
      optional: true,
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "callbackColumnIds",
      description: "Pre-resolved column ID string from GetColumnIds for the log/callback table.",
      optional: true,
    }),
  ],
  resultType: coda.ValueType.String,
  execute: async (
    [
      workerUrl,
      framerProjectUrl,
      tableIdOrName,
      collectionName,
      slugFieldId,
      rowId,
      publish,
      initialDelayMs,
      statusColumnId,
      logTableIdOrName,
      logRowId,
      messageColumnId,
      sourceStatusColumnId,
      bypassConvex,
      columnIds,
      callbackColumnIds,
    ],
    context,
  ) => {
    const docId = context.invocationLocation?.docId;
    const invocationRowId = (context.invocationLocation as unknown as { rowId?: string } | undefined)?.rowId || "";
    if (!docId) {
      throw new coda.UserVisibleError("Could not determine document ID");
    }

    const requestId = createRequestId();
    const hasExplicitCallbackTable = Boolean(logTableIdOrName);
    const callbackTableInput = hasExplicitCallbackTable
      ? String(logTableIdOrName || "").trim()
      : "";
    const callbackTableName = hasExplicitCallbackTable
      ? normalizeCallbackTableNameOrId(logTableIdOrName, "")
      : normalizeCallbackTableNameOrId(tableIdOrName, String(tableIdOrName));
    const explicitLogRowSelector = String(logRowId || "").trim() === String(rowId || "").trim()
      ? requestId
      : (logRowId || requestId);
    const callbackRowSelector = normalizeCallbackRowSelector(
      hasExplicitCallbackTable ? explicitLogRowSelector : (logRowId || invocationRowId || rowId),
    );
    const defaultStatusColumn = logTableIdOrName ? "Status" : "Server Status";
    const requestedStatusColumn = normalizeCallbackColumnNameOrId(statusColumnId);
    const requestedSourceStatusColumn = hasExplicitCallbackTable && looksLikeSourceStatusColumn(requestedStatusColumn)
      ? requestedStatusColumn
      : "";
    const resolvedStatusColumn = requestedSourceStatusColumn
      ? defaultStatusColumn
      : (requestedStatusColumn || defaultStatusColumn);
    const resolvedSourceStatusColumn = normalizeCallbackColumnNameOrId(
      sourceStatusColumnId || requestedSourceStatusColumn || (hasExplicitCallbackTable ? "Server Status" : ""),
    );
    const statusSlugField = hasExplicitCallbackTable ? "Request id" : slugFieldId;

    const callbackPayload = {
      statusDocId: docId,
      statusTableIdOrName: callbackTableName || (hasExplicitCallbackTable ? "" : tableIdOrName),
      statusTableInput: callbackTableInput,
      statusRow: callbackRowSelector,
      statusRowSelector: callbackRowSelector,
      statusColumn: resolvedStatusColumn,
      statusColumnNameOrId: resolvedStatusColumn,
      statusSlugField,
      messageColumnId: normalizeCallbackColumnNameOrId(messageColumnId),
      sourceStatusColumnId: resolvedSourceStatusColumn,
      statusSlugFieldId: statusSlugField,
    };

    const resolvedRowId = invocationRowId || rowId;
    const normalizedColumnIds = String(columnIds || "").trim();
    const normalizedCallbackColumnIds = String(callbackColumnIds || "").trim();

    const payload = {
      requestId,
      idempotencyKey: makeIdempotencyKey(requestId),
      docId,
      tableIdOrName,
      framerProjectUrl,
      collectionName,
      slugFieldId,
      rowId: resolvedRowId,
      action: "deleteRow",
      publish: Boolean(publish),
      initialDelayMs: typeof initialDelayMs === "number" ? initialDelayMs : 1200,
      bypassConvex: Boolean(bypassConvex),
      ...(normalizedColumnIds ? { columnIds: normalizedColumnIds } : {}),
      ...(normalizedCallbackColumnIds ? { callbackColumnIds: normalizedCallbackColumnIds } : {}),
      callback: callbackPayload,
    };

    return runSyncAsync(workerUrl, payload, context);
  },
});

pack.addFormula({
  name: "GetSyncStatus",
  description: "Get current status text for a previously submitted async sync job",
  isAction: true,
  parameters: [
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "workerUrl",
      description:
        "Sync endpoint URL (e.g., https://coda-to-framer-node.vercel.app/api/sync)",
    }),
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "jobId",
      description: "Job ID returned by SyncTableToFramer or SyncRowToFramer",
    }),
  ],
  resultType: coda.ValueType.String,
  execute: async ([workerUrl, jobId], context) => {
    return getSyncStatus(workerUrl, jobId, context);
  },
});

pack.addFormula({
  name: "ExtractSyncJobId",
  description: "Extract the async sync job ID from the action return text",
  isAction: false,
  parameters: [
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "syncResponse",
      description: "Response text returned by SyncTableToFramer or SyncRowToFramer",
    }),
  ],
  resultType: coda.ValueType.String,
  execute: async ([syncResponse]) => {
    return extractJobId(syncResponse);
  },
});

pack.addFormula({
  name: "IsSyncTerminalStatus",
  description: "Return true when a sync status text indicates completion or failure",
  isAction: false,
  parameters: [
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "statusText",
      description: "Status text from GetSyncStatus or sync callback columns",
    }),
  ],
  resultType: coda.ValueType.Boolean,
  execute: async ([statusText]) => {
    return isSyncTerminalStatus(statusText);
  },
});

pack.addFormula({
  name: "NormalizeSyncStatus",
  description: "Normalize sync status text to one of: pending, running, succeeded, failed, unknown",
  isAction: false,
  parameters: [
    coda.makeParameter({
      type: coda.ParameterType.String,
      name: "statusText",
      description: "Status text from GetSyncStatus or your status column",
    }),
  ],
  resultType: coda.ValueType.String,
  execute: async ([statusText]) => {
    return normalizeSyncStatus(statusText);
  },
});

// ---------------------------------------------------------------------------
// SyncRowToConvex: sends the row's values (from thisRow in the button) to
// Convex through the worker's /api/convex-push (a pack can only reach one
// domain). Nothing reads the Coda API back, so its lag behind the UI doesn't
// matter and no delay or retry is needed.
// ---------------------------------------------------------------------------

function formatDateInZone(value: Date | undefined, timeZone: string) {
  if (!value || Number.isNaN(value.getTime())) return undefined;
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value);
}

function optionalText(value: unknown) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text ? text : undefined;
}

pack.addFormula({
  name: "SyncRowToConvex",
  description:
    "Send this row's values to Convex (the app backend). Pass values from thisRow; returns what Convex stored.",
  isAction: true,
  parameters: [
    coda.makeParameter({ type: coda.ParameterType.String, name: "workerUrl", description: "Worker URL (e.g., https://coda-to-framer-node.vercel.app/api/sync); /api/convex-push is used" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "tableIdOrName", description: "Coda table ID or name" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "rowId", description: "thisRow.RowId() or the API row ID (i-abc123); used when the button can't tell" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "name", description: "Event name" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "shortName", description: "Short Name (becomes the slug)" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "type", description: "Event type", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "status", description: "Coda Status (Published, Save the Date, Completed, Cancelled...)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Date, name: "startDate", description: "Start date", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "startTime", description: "Start time as text, e.g. thisRow.StartTime.ToText()", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Date, name: "endDate", description: "End date (defaults to start date)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "endTime", description: "End time as text", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "location", description: "Public location (city or area)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "exactAddress", description: "Exact address (registrants only). For several locations, one line each: \"Wake Forest: 123 Main St\"", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "zoomLink", description: "Zoom link (registrants at the Zoom location only)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Markdown, name: "description", description: "Event description (rich text, sent as Markdown)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "graphicUrl", description: "Graphic image URL", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "eaUrl", description: "EA signup form URL", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "eaEventId", description: "EA event ID", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "externalSignupUrl", description: "Signup URL outside EA, if any", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Boolean, name: "live", description: "Live checkbox", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Boolean, name: "notOnEvents", description: "Not on events page checkbox", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Number, name: "capacity", description: "Capacity", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "changeNote", description: "What changed (for registrant update notices)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "candidateId", description: "CandidateID (for the website)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Boolean, name: "publish", description: "Publish the website after updating it (default true)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Boolean, name: "createEaEvent", description: "Create the EA event if the row doesn't have one yet", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "eaLocations", description: "EA locations, separated by semicolons (each becomes a choice on the form)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "eaRoles", description: "EA roles, separated by semicolons (default: the event type's usual role)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "eaEventType", description: "EA event type, if different from Type (e.g. Hybrid)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Boolean, name: "eaDryRun", description: "Show what would be created in EA without creating it", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Markdown, name: "confirmationEmail", description: "Confirmation Email text (rich text, sent as Markdown)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Markdown, name: "confirmationExtras", description: "Conf Email Extras text (rich text, sent as Markdown)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "confirmationSubject", description: "Confirmation email subject (e.g. the event type's Conf Email Subject from Event Templates)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Markdown, name: "confirmationPage", description: "Confirmation Page text shown after signup (rich text, sent as Markdown)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "revealLocation", description: "When registrants see the exact address: 3 Days Before, 1 Day Before, 2 Hours Before (blank = right away)", optional: true }),
  ],
  resultType: coda.ValueType.String,
  execute: async (
    [
      workerUrl, tableIdOrName, rowIdParam, name, shortName, type, status,
      startDate, startTime, endDate, endTime,
      location, exactAddress, zoomLink, description, graphicUrl,
      eaUrl, eaEventId, externalSignupUrl, live, notOnEvents, capacity, changeNote,
      candidateId, publish, createEaEvent, eaLocations, eaRoles, eaEventType, eaDryRun,
      confirmationEmail, confirmationExtras, confirmationSubject, confirmationPage,
      revealLocation,
    ],
    context,
  ) => {
    const docId = context.invocationLocation?.docId;
    if (!docId) throw new coda.UserVisibleError("Could not determine document ID");
    const invocation = context.invocationLocation as unknown as { rowId?: string } | undefined;
    const rowId = invocation?.rowId || String(rowIdParam || "").trim();
    if (!rowId) throw new coda.UserVisibleError("Could not determine row ID");

    const timeZone = context.timezone || "America/New_York";
    let base = String(workerUrl || "").trim().replace(/\/+$/, "");
    if (base.endsWith("/api/sync")) base = base.slice(0, -"/api/sync".length);
    if (!base) throw new coda.UserVisibleError("workerUrl is required");
    const requestId = createRequestId();

    const values = {
      name: optionalText(name),
      shortName: optionalText(shortName),
      type: optionalText(type),
      status: optionalText(status),
      startDate: formatDateInZone(startDate, timeZone),
      startTime: optionalText(startTime),
      endDate: formatDateInZone(endDate, timeZone),
      endTime: optionalText(endTime),
      location: optionalText(location),
      exactAddress: optionalText(exactAddress),
      zoomLink: optionalText(zoomLink),
      description: optionalText(description),
      graphicUrl: optionalText(graphicUrl),
      eaUrl: optionalText(eaUrl),
      eaEventId: optionalText(eaEventId),
      externalSignupUrl: optionalText(externalSignupUrl),
      live: live ?? undefined,
      notOnEvents: notOnEvents ?? undefined,
      capacity: typeof capacity === "number" ? capacity : undefined,
      changeNote: optionalText(changeNote),
      candidateId: optionalText(candidateId),
      createEaEvent: createEaEvent ?? undefined,
      eaLocations: optionalText(eaLocations),
      eaRoles: optionalText(eaRoles),
      eaEventType: optionalText(eaEventType),
      eaDryRun: eaDryRun ?? undefined,
      confirmationEmail: optionalText(confirmationEmail),
      confirmationExtras: optionalText(confirmationExtras),
      confirmationSubject: optionalText(confirmationSubject),
      confirmationPage: optionalText(confirmationPage),
      revealLocation: optionalText(revealLocation),
    };

    let response: coda.FetchResponse<any>;
    try {
      response = await context.fetcher.fetch({
        method: "POST",
        url: `${base}/api/convex-push`,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ docId, tableIdOrName, rowId, requestId, publish: publish ?? true, values }),
      });
    } catch (error: any) {
      const body = error?.body;
      const message = (body && (body.error || body.message)) || error?.message || "Unknown error";
      throw new coda.UserVisibleError(`Convex sync failed (${error?.statusCode ?? "?"}): ${message}`);
    }

    const result = response.body || {};
    if (!result.ok) {
      throw new coda.UserVisibleError(`Convex sync failed: ${result.error || "Unknown error"}`);
    }
    if (result.deduped) return `⏳ Already syncing (job ${result.jobId})`;
    if (typeof result.message === "string" && result.message) {
      const extra = Array.isArray(result.warnings) && result.warnings.length ? ` Warnings: ${result.warnings.join("; ")}` : "";
      return result.message + extra;
    }

    const when = typeof result.startsAt === "number"
      ? new Date(result.startsAt).toLocaleString("en-US", { timeZone, dateStyle: "medium", timeStyle: "short" })
      : "no start time";
    const parts = [
      `${result.created ? "Created" : "Updated"} in Convex`,
      `${result.status}, ${when}`,
    ];
    if (result.timeOrLocationChanged) parts.push("time or location changed");
    if (Array.isArray(result.warnings) && result.warnings.length) parts.push(`warnings: ${result.warnings.join("; ")}`);
    return parts.join(" · ");
  },
});

// ---------------------------------------------------------------------------
// SendRowToEa: creates the row's EA event (or links one that already exists)
// and writes EA Event ID, EA Event Link and EA Status back to the row. Safe to
// run twice, so a Coda automation can call it. Goes through the worker's
// /api/convex-push with action "sendToEa".
// ---------------------------------------------------------------------------

pack.addFormula({
  name: "SendRowToEa",
  description:
    "Create this row's event in EveryAction, or update its name, date and times if it's already there. Writes EA Event ID, EA Event Link and EA Status back to the row.",
  isAction: true,
  parameters: [
    coda.makeParameter({ type: coda.ParameterType.String, name: "workerUrl", description: "Worker URL (e.g., https://coda-to-framer-node.vercel.app)" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "tableIdOrName", description: "Coda table ID or name" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "rowId", description: "thisRow.RowId() or the API row ID (i-abc123); used when the button can't tell" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "name", description: "Event name (EA event name)" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "shortName", description: "Short Name (EA calendar name, 12 characters max)" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "type", description: "Event type (EA event type)" }),
    coda.makeParameter({ type: coda.ParameterType.Date, name: "startDate", description: "Start date" }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "startTime", description: "Start time as text, e.g. thisRow.StartTime.ToText()" }),
    coda.makeParameter({ type: coda.ParameterType.Date, name: "endDate", description: "End date (defaults to start date)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "endTime", description: "End time as text", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "location", description: "Location text; becomes the EA location (found by exact name, or created)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Markdown, name: "description", description: "Description (sent to EA as plain text)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "eaEventId", description: "The row's EA Event ID, if it has one (then its name, date and times are updated instead)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "eaLocations", description: "Several EA locations, separated by semicolons (Social and Hybrid only); overrides location", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "eaRoles", description: "EA roles, separated by semicolons (default: the roles recent events of this type used)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.String, name: "eaEventType", description: "EA event type, if different from Type (e.g. Hybrid)", optional: true }),
    coda.makeParameter({ type: coda.ParameterType.Boolean, name: "dryRun", description: "Only show what would be created (in EA Status)", optional: true }),
  ],
  resultType: coda.ValueType.String,
  execute: async (
    [
      workerUrl, tableIdOrName, rowIdParam, name, shortName, type,
      startDate, startTime, endDate, endTime, location, description,
      eaEventId, eaLocations, eaRoles, eaEventType, dryRun,
    ],
    context,
  ) => {
    const docId = context.invocationLocation?.docId;
    if (!docId) throw new coda.UserVisibleError("Could not determine document ID");
    const invocation = context.invocationLocation as unknown as { rowId?: string } | undefined;
    const rowId = invocation?.rowId || String(rowIdParam || "").trim();
    if (!rowId) throw new coda.UserVisibleError("Could not determine row ID");

    const timeZone = context.timezone || "America/New_York";
    let base = String(workerUrl || "").trim().replace(/\/+$/, "");
    if (base.endsWith("/api/sync")) base = base.slice(0, -"/api/sync".length);
    if (!base) throw new coda.UserVisibleError("workerUrl is required");

    const values = {
      name: optionalText(name),
      shortName: optionalText(shortName),
      type: optionalText(type),
      startDate: formatDateInZone(startDate, timeZone),
      startTime: optionalText(startTime),
      endDate: formatDateInZone(endDate, timeZone),
      endTime: optionalText(endTime),
      location: optionalText(location),
      description: optionalText(description),
      eaEventId: optionalText(eaEventId),
      eaLocations: optionalText(eaLocations),
      eaRoles: optionalText(eaRoles),
      eaEventType: optionalText(eaEventType),
      eaDryRun: dryRun ?? undefined,
    };

    let response: coda.FetchResponse<any>;
    try {
      response = await context.fetcher.fetch({
        method: "POST",
        url: `${base}/api/convex-push`,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "sendToEa", docId, tableIdOrName, rowId, requestId: createRequestId(), values }),
      });
    } catch (error: any) {
      const body = error?.body;
      const message = (body && (body.error || body.message)) || error?.message || "Unknown error";
      throw new coda.UserVisibleError(`Send to EA failed (${error?.statusCode ?? "?"}): ${message}`);
    }
    const result = response.body || {};
    if (typeof result.message !== "string") {
      throw new coda.UserVisibleError(`Send to EA failed: ${result.error || "Unknown error"}`);
    }
    const extra = Array.isArray(result.warnings) && result.warnings.length ? ` Warnings: ${result.warnings.join("; ")}` : "";
    return result.message + extra;
  },
});

// ---------------------------------------------------------------------------
// SendResultsToConvex: asks Convex to re-import All Results, apply staff
// decisions from Result Matches, re-match names to EA VAN IDs and write the
// matches back to Result Matches. Goes through the worker's
// /api/convex-results (a pack can only reach one domain).
// ---------------------------------------------------------------------------

pack.addFormula({
  name: "SendResultsToConvex",
  description:
    "Send this season's results to the app: Convex re-imports All Results, matches names to EA, and fills Result Matches in about a minute.",
  isAction: true,
  parameters: [
    coda.makeParameter({ type: coda.ParameterType.String, name: "workerUrl", description: "Worker URL (e.g., https://coda-to-framer-node.vercel.app); /api/convex-results is used" }),
    coda.makeParameter({ type: coda.ParameterType.Number, name: "season", description: "Season year (defaults to this year)", optional: true }),
  ],
  resultType: coda.ValueType.String,
  execute: async ([workerUrl, season], context) => {
    let base = String(workerUrl || "").trim().replace(/\/+$/, "");
    if (base.endsWith("/api/sync")) base = base.slice(0, -"/api/sync".length);
    if (!base) throw new coda.UserVisibleError("workerUrl is required");

    let response: coda.FetchResponse<any>;
    try {
      response = await context.fetcher.fetch({
        method: "POST",
        url: `${base}/api/convex-results`,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(season ? { season } : {}),
      });
    } catch (error: any) {
      const body = error?.body;
      const message = (body && (body.error || body.message)) || error?.message || "Unknown error";
      throw new coda.UserVisibleError(`Send results failed (${error?.statusCode ?? "?"}): ${message}`);
    }
    const result = response.body || {};
    if (!result.ok) throw new coda.UserVisibleError(`Send results failed: ${result.error || "Unknown error"}`);
    return `Sent ${result.season} results. Result Matches updates in about a minute.`;
  },
});
