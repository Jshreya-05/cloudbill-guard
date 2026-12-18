import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { MAX_CSV_BYTES } from "../services/billingCsvService.js";
import { BillingImportError } from "../services/billingImportService.js";
import { createApp } from "../app.js";

const validCsv = Buffer.from([
  "billingDate,provider,serviceName,cost,currency,quantity",
  "2026-01-15,AWS,Compute,3.2,USD,1",
].join("\n"));
const validId = "65b0c1a8b7c8d9e0f1a2b3c4";
const importSummary = {
  _id: validId,
  originalFileName: "jan.csv",
  provider: "AWS",
  status: "completed",
  uploadedAt: new Date("2026-01-16T00:00:00.000Z"),
  recordCount: 1,
  totalCost: 3.2,
  currency: "USD",
  billingPeriodStart: new Date("2026-01-01T00:00:00.000Z"),
  billingPeriodEnd: new Date("2026-01-31T00:00:00.000Z"),
  validationErrors: [],
  summary: "Imported 1 billing records.",
};

function createFakeService(overrides = {}) {
  const state = {
    records: [],
    uploadCalls: [],
    listCalls: [],
    detailCalls: [],
  };
  const service = {
    async importBillingCsv(input) {
      state.uploadCalls.push(input);
      if (input.parsedCsv.errors.length > 0) {
        return {
          status: "failed",
          billingImport: {
            ...importSummary,
            status: "failed",
            recordCount: 0,
            totalCost: 0,
            validationErrors: input.parsedCsv.errors,
            summary: "Import validation failed; no billing records were saved.",
          },
          validationErrors: input.parsedCsv.errors,
        };
      }

      state.records.push(...input.parsedCsv.records);
      return {
        status: "completed",
        billingImport: {
          ...importSummary,
          originalFileName: input.originalFileName,
          recordCount: input.parsedCsv.records.length,
        },
      };
    },
    async listImports(options) {
      state.listCalls.push(options);
      return {
        imports: [importSummary],
        page: options.page,
        limit: options.limit,
        total: 1,
      };
    },
    async getImportById(id) {
      state.detailCalls.push(id);
      return id === validId ? importSummary : null;
    },
    ...overrides,
  };

  return { service, state };
}

async function createApi(service) {
  const server = createApp(service).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function multipart(fields = {}, file) {
  const boundary = "----cloudbill-guard-test-boundary";
  const chunks = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  if (file) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.mimeType ?? "text/csv"}\r\n\r\n`,
      ),
      file.buffer,
      Buffer.from("\r\n"),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function sendRequest(api, method, path, multipartBody) {
  const headers = multipartBody
    ? {
        "content-type": multipartBody.contentType,
        "content-length": multipartBody.body.length,
      }
    : {};

  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: "127.0.0.1",
        port: api.port,
        method,
        path,
        headers,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            statusCode: response.statusCode,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        });
      },
    );
    request.on("error", reject);
    if (multipartBody) {
      request.write(multipartBody.body);
    }
    request.end();
  });
}

function importFields() {
  return {
    provider: "aws",
    billingPeriodStart: "2026-01-01",
    billingPeriodEnd: "2026-01-31",
  };
}

test("POST uploads a CSV and returns the completed import", async (t) => {
  const { service, state } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const response = await sendRequest(
    api,
    "POST",
    "/api/billing-imports",
    multipart(importFields(), { name: "jan.csv", buffer: validCsv }),
  );

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.success, true);
  assert.equal(response.body.data.billingImport.status, "completed");
  assert.equal(state.uploadCalls.length, 1);
  assert.equal(state.uploadCalls[0].parsedCsv.records.length, 1);
});

test("POST rejects a missing CSV file", async (t) => {
  const { service, state } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const response = await sendRequest(
    api,
    "POST",
    "/api/billing-imports",
    multipart(importFields()),
  );

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.error.code, "INVALID_CSV");
  assert.equal(state.uploadCalls.length, 0);
});

test("POST rejects a non-CSV filename", async (t) => {
  const { service, state } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const response = await sendRequest(
    api,
    "POST",
    "/api/billing-imports",
    multipart(importFields(), { name: "jan.txt", buffer: validCsv }),
  );

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.error.code, "INVALID_CSV");
  assert.equal(state.uploadCalls.length, 0);
});

test("POST rejects uploads above the configured file-size limit", async (t) => {
  const { service, state } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const response = await sendRequest(
    api,
    "POST",
    "/api/billing-imports",
    multipart(importFields(), {
      name: "large.csv",
      buffer: Buffer.alloc(MAX_CSV_BYTES + 1, 0x61),
    }),
  );

  assert.equal(response.statusCode, 413);
  assert.equal(response.body.error.code, "CSV_TOO_LARGE");
  assert.equal(state.uploadCalls.length, 0);
});

test("POST rejects malformed CSV before persistence", async (t) => {
  const { service, state } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const malformedCsv = Buffer.from(
    'billingDate,provider,serviceName,cost,currency,quantity\n2026-01-15,AWS,"Compute,3.2,USD,1',
  );
  const response = await sendRequest(
    api,
    "POST",
    "/api/billing-imports",
    multipart(importFields(), { name: "broken.csv", buffer: malformedCsv }),
  );

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.error.code, "INVALID_CSV");
  assert.equal(state.uploadCalls.length, 0);
  assert.equal(state.records.length, 0);
});

test("POST returns row validation errors without leaving billing records", async (t) => {
  const { service, state } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const invalidCsv = Buffer.from([
    "billingDate,provider,serviceName,cost,currency,quantity",
    "2026-01-15,AWS,Compute,-1,USD,1",
  ].join("\n"));
  const response = await sendRequest(
    api,
    "POST",
    "/api/billing-imports",
    multipart(importFields(), { name: "invalid.csv", buffer: invalidCsv }),
  );

  assert.equal(response.statusCode, 422);
  assert.equal(response.body.error.code, "IMPORT_VALIDATION_FAILED");
  assert.ok(response.body.error.details.some((error) => error.field === "cost"));
  assert.equal(state.records.length, 0);
});

test("POST returns a safe conflict for duplicate imports", async (t) => {
  const { service } = createFakeService({
    async importBillingCsv() {
      throw new BillingImportError(
        "A completed import already exists for this provider, period, and file.",
        409,
        "DUPLICATE_IMPORT",
      );
    },
  });
  const api = await createApi(service);
  t.after(() => api.close());

  const response = await sendRequest(
    api,
    "POST",
    "/api/billing-imports",
    multipart(importFields(), { name: "jan.csv", buffer: validCsv }),
  );

  assert.equal(response.statusCode, 409);
  assert.equal(response.body.error.code, "DUPLICATE_IMPORT");
});

test("GET returns import history with pagination metadata", async (t) => {
  const { service, state } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const response = await sendRequest(api, "GET", "/api/billing-imports");

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.success, true);
  assert.equal(response.body.data.imports.length, 1);
  assert.deepEqual(response.body.data.pagination, {
    page: 1,
    limit: 20,
    total: 1,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  assert.deepEqual(state.listCalls, [{ page: 1, limit: 20 }]);
});

test("GET validates page and limit parameters", async (t) => {
  const { service, state } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const invalidPage = await sendRequest(
    api,
    "GET",
    "/api/billing-imports?page=0",
  );
  const excessiveLimit = await sendRequest(
    api,
    "GET",
    "/api/billing-imports?limit=101",
  );

  assert.equal(invalidPage.statusCode, 400);
  assert.equal(invalidPage.body.error.code, "INVALID_PAGINATION");
  assert.equal(excessiveLimit.statusCode, 400);
  assert.equal(excessiveLimit.body.error.code, "INVALID_PAGINATION");
  assert.equal(state.listCalls.length, 0);
});

test("GET returns import details and summary", async (t) => {
  const { service, state } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const response = await sendRequest(
    api,
    "GET",
    `/api/billing-imports/${validId}`,
  );

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.data.billingImport._id, validId);
  assert.equal(response.body.data.billingImport.summary, importSummary.summary);
  assert.deepEqual(state.detailCalls, [validId]);
});

test("GET rejects an invalid MongoDB ObjectId", async (t) => {
  const { service, state } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const response = await sendRequest(
    api,
    "GET",
    "/api/billing-imports/not-an-object-id",
  );

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.error.code, "INVALID_IMPORT_ID");
  assert.equal(state.detailCalls.length, 0);
});

test("GET returns 404 when an import does not exist", async (t) => {
  const { service } = createFakeService();
  const api = await createApi(service);
  t.after(() => api.close());

  const response = await sendRequest(
    api,
    "GET",
    "/api/billing-imports/65b0c1a8b7c8d9e0f1a2b3c5",
  );

  assert.equal(response.statusCode, 404);
  assert.equal(response.body.error.code, "IMPORT_NOT_FOUND");
});

test("API errors do not expose internal messages and unknown routes return 404", async (t) => {
  const secretLikeMessage = "mongodb://private-user:private-password@db.example";
  const { service } = createFakeService({
    async listImports() {
      throw new Error(secretLikeMessage);
    },
  });
  const api = await createApi(service);
  t.after(() => api.close());

  const failedRequest = await sendRequest(
    api,
    "GET",
    "/api/billing-imports",
  );
  const missingRoute = await sendRequest(api, "GET", "/api/unknown");

  assert.equal(failedRequest.statusCode, 500);
  assert.equal(failedRequest.body.error.code, "INTERNAL_SERVER_ERROR");
  assert.equal(JSON.stringify(failedRequest.body).includes(secretLikeMessage), false);
  assert.equal(missingRoute.statusCode, 404);
  assert.equal(missingRoute.body.error.code, "NOT_FOUND");
});
