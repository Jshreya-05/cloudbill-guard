import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import BillingRecord from "../models/BillingRecord.js";
import Budget from "../models/Budget.js";
import validateBillingRecordsAgainstImport from "../services/billingRecordValidationService.js";

const billingImport = {
  provider: "AWS",
  currency: "USD",
  billingPeriodStart: new Date("2026-01-01T00:00:00.000Z"),
  billingPeriodEnd: new Date("2026-01-31T23:59:59.999Z"),
};

function makeRecord(overrides = {}) {
  return {
    provider: "AWS",
    currency: "USD",
    billingDate: new Date("2026-01-15T12:00:00.000Z"),
    ...overrides,
  };
}

test("import validation accepts matching rows at both inclusive period boundaries", () => {
  assert.deepEqual(
    validateBillingRecordsAgainstImport(billingImport, [
      makeRecord({ billingDate: billingImport.billingPeriodStart }),
      makeRecord({ billingDate: billingImport.billingPeriodEnd }),
    ]),
    [],
  );
});

test("import validation reports provider, currency, and date errors by row", () => {
  const errors = validateBillingRecordsAgainstImport(billingImport, [
    makeRecord({
      provider: "Azure",
      currency: "EUR",
      billingDate: new Date("2026-02-01T00:00:00.000Z"),
    }),
    makeRecord({ billingDate: "not-a-date" }),
  ]);

  assert.deepEqual(
    errors.map(({ recordIndex, field }) => ({ recordIndex, field })),
    [
      { recordIndex: 0, field: "provider" },
      { recordIndex: 0, field: "currency" },
      { recordIndex: 0, field: "billingDate" },
      { recordIndex: 1, field: "billingDate" },
    ],
  );
});

test("import validation rejects malformed import context and records input", () => {
  assert.equal(
    validateBillingRecordsAgainstImport(
      { ...billingImport, billingPeriodEnd: new Date("2025-01-01T00:00:00Z") },
      [],
    )[0].field,
    "billingImport.billingPeriod",
  );
  assert.equal(
    validateBillingRecordsAgainstImport(billingImport, null)[0].field,
    "records",
  );
});

test("fingerprinted fields are immutable on document updates", async () => {
  const source = new BillingRecord({
    billingImport: new mongoose.Types.ObjectId(),
    ...makeRecord(),
    serviceName: "Compute",
    quantity: 1,
    cost: 5,
  });
  await source.validate();

  const hydrated = BillingRecord.hydrate(source.toObject());
  hydrated.cost = 99;
  await hydrated.validate();

  assert.equal(hydrated.cost, 5);
  assert.equal(
    BillingRecord.schema.path("cost").options.immutable,
    true,
  );
});

test("query update middleware rejects fingerprint and import changes", async () => {
  const hook = BillingRecord.schema.s.hooks._pres
    .get("findOneAndUpdate")
    .find(({ fn }) => fn.name === "rejectImmutableChanges");
  assert.ok(hook);

  assert.throws(
    () => hook.fn.call({
      getUpdate: () => ({ $set: { "tags.owner": "changed" } }),
    }),
    /immutable after creation/,
  );
  assert.throws(
    () => hook.fn.call({
      getUpdate: () => ({ $set: { billingImport: new mongoose.Types.ObjectId() } }),
    }),
    /immutable after creation/,
  );
  assert.doesNotThrow(() => hook.fn.call({
    getUpdate: () => ({ $set: { updatedAt: new Date() } }),
  }));
});

test("replacement and bulk update hooks reject unsafe writes", async () => {
  const replacementHook = BillingRecord.schema.s.hooks._pres
    .get("replaceOne")
    .find(({ fn }) => fn.name === "rejectImmutableChanges");
  const bulkHook = BillingRecord.schema.s.hooks._pres
    .get("bulkWrite")
    .find(({ fn }) => fn.name === "validateBulkRecordWrites");

  assert.throws(
    () => replacementHook.fn.call({ getUpdate: () => ({ cost: 10 }) }),
    /Replacement updates are not supported/,
  );
  await assert.rejects(
    () => bulkHook.fn([
      { updateOne: { filter: {}, update: { $set: { cost: 10 } } } },
    ]),
    /Bulk updates and replacements/,
  );

  const operations = [{
    insertOne: {
      document: {
        billingImport: new mongoose.Types.ObjectId(),
        ...makeRecord(),
        serviceName: "Compute",
        quantity: 1,
        cost: 5,
      },
    },
  }];
  await bulkHook.fn.call(BillingRecord, operations);
  assert.match(
    operations[0].insertOne.document.duplicateFingerprint,
    /^[a-f0-9]{64}$/,
  );
});

test("budget service names normalize blank values while retaining named scopes", () => {
  const blankBudget = new Budget({
    month: 1,
    year: 2026,
    amount: 100,
    currency: "USD",
    serviceName: "   ",
  });
  const namedBudget = new Budget({
    month: 1,
    year: 2026,
    amount: 100,
    currency: "USD",
    serviceName: " Compute ",
  });

  assert.equal(blankBudget.serviceName, undefined);
  assert.equal(namedBudget.serviceName, "Compute");

  const uniqueIndex = Budget.schema.indexes().find(([, options]) => options.unique);
  assert.deepEqual(uniqueIndex[0], {
    year: 1,
    month: 1,
    currency: 1,
    provider: 1,
    serviceName: 1,
  });
});

test("billingImport compound indexes replace the standalone prefix index", () => {
  const indexes = BillingRecord.schema.indexes().map(([keys]) => keys);

  assert.equal(
    indexes.some((keys) => Object.keys(keys).length === 1 && keys.billingImport === 1),
    false,
  );
  assert.ok(indexes.some((keys) => keys.billingImport === 1 && keys.billingDate === 1));
  assert.ok(
    indexes.some((keys) => keys.billingImport === 1 && keys.duplicateFingerprint === 1),
  );
});
