import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import BillingImport from "../models/BillingImport.js";
import BillingRecord from "../models/BillingRecord.js";
import {
  BillingImportError,
  createBillingImportService,
} from "../services/billingImportService.js";

const validCsv = Buffer.from([
  "billingDate,provider,serviceName,cost,currency,quantity",
  "2026-01-15,AWS,Compute,3.2,USD,1",
  "2026-01-16,AWS,Storage,2,USD,4",
].join("\n"));

function createFakePersistence({ insertManyError } = {}) {
  const state = { imports: [], records: [], sessions: 0 };
  let nextId = 1;

  class FakeSession {
    async withTransaction(callback) {
      const importsBefore = [...state.imports];
      const recordsBefore = [...state.records];
      try {
        return await callback();
      } catch (error) {
        state.imports = importsBefore;
        state.records = recordsBefore;
        throw error;
      }
    }

    async endSession() {}
  }

  class FakeImportDocument {
    constructor(values) {
      Object.assign(this, values);
      this._id = (nextId++).toString(16).padStart(24, "0");
    }

    async save({ session }) {
      assert.ok(session instanceof FakeSession);
      const duplicate = state.imports.find(
        (existing) =>
          existing !== this &&
          existing.status === "completed" &&
          existing.provider === this.provider &&
          existing.billingPeriodStart.getTime() === this.billingPeriodStart.getTime() &&
          existing.billingPeriodEnd.getTime() === this.billingPeriodEnd.getTime() &&
          existing.sourceFileHash === this.sourceFileHash,
      );
      if (this.status === "completed" && duplicate) {
        const error = new Error("duplicate key");
        error.code = 11000;
        error.keyPattern = { sourceFileHash: 1 };
        throw error;
      }
      if (!state.imports.includes(this)) {
        state.imports.push(this);
      }
      return this;
    }
  }

  const FakeBillingImportModel = {
    async create([values], { session }) {
      assert.ok(session instanceof FakeSession);
      const document = new FakeImportDocument(values);
      state.imports.push(document);
      return [document];
    },
    find() {
      const query = {
        sort() { return this; },
        skip() { return this; },
        limit() { return this; },
        lean() { return Promise.resolve(state.imports); },
      };
      return query;
    },
    countDocuments: async () => state.imports.length,
    findById: (id) => ({
      lean: async () => state.imports.find((record) => record._id === id) ?? null,
    }),
  };

  function FakeBillingRecordModel(values) {
    this.document = new BillingRecord(values);
  }
  FakeBillingRecordModel.prototype.validate = function validate() {
    return this.document.validate();
  };
  Object.defineProperty(FakeBillingRecordModel.prototype, "duplicateFingerprint", {
    get() {
      return this.document.duplicateFingerprint;
    },
  });
  FakeBillingRecordModel.prototype.toObject = function toObject(options) {
    return this.document.toObject(options);
  };
  FakeBillingRecordModel.insertMany = async (documents, { session, ordered }) => {
    assert.ok(session instanceof FakeSession);
    assert.equal(ordered, true);
    if (insertManyError) {
      throw insertManyError;
    }
    state.records.push(...documents);
    return documents;
  };

  return {
    state,
    service: createBillingImportService({
      BillingImportModel: FakeBillingImportModel,
      BillingRecordModel: FakeBillingRecordModel,
      startSession: async () => {
        state.sessions += 1;
        return new FakeSession();
      },
    }),
  };
}

function importInput(buffer = validCsv) {
  return {
    buffer,
    originalFileName: "exports\\jan.csv",
    provider: "aws",
    billingPeriodStart: "2026-01-01",
    billingPeriodEnd: "2026-01-31",
  };
}

test("persists validated records and import totals atomically", async () => {
  const { service, state } = createFakePersistence();
  const result = await service.importBillingCsv(importInput());

  assert.equal(result.status, "completed");
  assert.equal(result.billingImport.originalFileName, "jan.csv");
  assert.equal(result.billingImport.provider, "AWS");
  assert.equal(result.billingImport.recordCount, 2);
  assert.equal(result.billingImport.totalCost, 5.2);
  assert.equal(
    result.billingImport.sourceFileHash,
    createHash("sha256").update(validCsv).digest("hex"),
  );
  assert.equal(state.imports.length, 1);
  assert.equal(state.records.length, 2);
  assert.ok(
    state.records.every(
      (record) => record.billingImport.toString() === result.billingImport._id,
    ),
  );
});

test("persists row validation failures without writing any records", async () => {
  const { service, state } = createFakePersistence();
  const invalidCsv = Buffer.from([
    "billingDate,provider,serviceName,cost,currency,quantity",
    "2026-02-01,AWS,Compute,-1,USD,1",
  ].join("\n"));
  const result = await service.importBillingCsv(importInput(invalidCsv));

  assert.equal(result.status, "failed");
  assert.equal(result.billingImport.recordCount, 0);
  assert.equal(result.billingImport.totalCost, 0);
  assert.ok(result.validationErrors.some((error) => error.row === 2 && error.field === "cost"));
  assert.equal(state.records.length, 0);
});

test("rejects provider, currency, and billing-period mismatches before persistence", async () => {
  const { service, state } = createFakePersistence();
  const mismatchCsv = Buffer.from([
    "billingDate,provider,serviceName,cost,currency,quantity",
    "2026-01-15,AWS,Storage,1,USD,1",
    "2026-02-01,GCP,Compute,1,EUR,1",
  ].join("\n"));
  const result = await service.importBillingCsv(importInput(mismatchCsv));

  assert.equal(result.status, "failed");
  assert.ok(result.validationErrors.some((error) => error.field === "provider"));
  assert.ok(result.validationErrors.some((error) => error.field === "currency"));
  assert.ok(result.validationErrors.some((error) => error.field === "billingDate"));
  assert.equal(state.records.length, 0);
});

test("rejects duplicate normalized rows within the same import", async () => {
  const { service, state } = createFakePersistence();
  const duplicateCsv = Buffer.from([
    "billingDate,provider,serviceName,cost,currency,quantity",
    "2026-01-15,AWS,Compute,3.2,USD,1",
    "2026-01-15,AWS,Compute,3.2,USD,1",
  ].join("\n"));
  const result = await service.importBillingCsv(importInput(duplicateCsv));

  assert.equal(result.status, "failed");
  assert.ok(result.validationErrors.some((error) => /duplicate of row 2/i.test(error.message)));
  assert.equal(state.records.length, 0);
});

test("maps completed-import uniqueness conflicts to a safe 409", async () => {
  const { service, state } = createFakePersistence();
  await service.importBillingCsv(importInput());

  await assert.rejects(
    service.importBillingCsv(importInput()),
    (error) =>
      error instanceof BillingImportError &&
      error.statusCode === 409 &&
      error.code === "DUPLICATE_IMPORT",
  );
  assert.equal(state.imports.filter((record) => record.status === "completed").length, 1);
  assert.equal(state.records.length, 2);
});

test("rolls back import and record writes when record persistence fails", async () => {
  const { service, state } = createFakePersistence({
    insertManyError: new Error("database unavailable"),
  });

  await assert.rejects(
    service.importBillingCsv(importInput()),
    (error) =>
      error instanceof BillingImportError &&
      error.statusCode === 500 &&
      error.code === "BILLING_IMPORT_PERSISTENCE_FAILED",
  );
  assert.deepEqual(state.imports, []);
  assert.deepEqual(state.records, []);
});

test("fails closed when the session cannot run transactions", async () => {
  const { service, state } = createFakePersistence();
  const noTransactionService = createBillingImportService({
    BillingImportModel: { create: async () => assert.fail("must not write") },
    BillingRecordModel: {},
    startSession: async () => ({
      withTransaction: async () => {
        const error = new Error("Transaction numbers are only allowed on a replica set member");
        error.code = 20;
        throw error;
      },
      endSession: async () => {},
    }),
  });

  await assert.rejects(
    noTransactionService.importBillingCsv(importInput()),
    (error) =>
      error instanceof BillingImportError &&
      error.statusCode === 503 &&
      error.code === "TRANSACTIONS_UNAVAILABLE",
  );
  assert.deepEqual(state.records, []);
});

test("exposes bounded import history and detail reads", async () => {
  const { service } = createFakePersistence();
  const created = await service.importBillingCsv(importInput());
  const page = await service.listImports({ page: 1, limit: 5 });

  assert.equal(page.page, 1);
  assert.equal(page.limit, 5);
  assert.equal(page.total, 1);
  assert.equal(page.imports.length, 1);
  assert.equal((await service.getImportById(created.billingImport._id))._id, created.billingImport._id);
  assert.equal(await service.getImportById("not-an-object-id"), null);
  await assert.rejects(
    service.listImports({ page: 0, limit: 101 }),
    (error) => error instanceof BillingImportError && error.statusCode === 400,
  );
});

test("defines a partial unique index for completed provider-period file hashes", () => {
  const uniqueIndex = BillingImport.schema.indexes().find(
    ([fields, options]) =>
      fields.sourceFileHash === 1 &&
      options.name === "uniq_completed_import_provider_period_hash",
  );
  assert.ok(uniqueIndex);
  assert.equal(uniqueIndex[1].unique, true);
  assert.equal(uniqueIndex[1].partialFilterExpression.status, "completed");
});
