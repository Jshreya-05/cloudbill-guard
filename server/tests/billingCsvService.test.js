import assert from "node:assert/strict";
import test from "node:test";
import {
  BillingCsvError,
  MAX_CSV_BYTES,
  MAX_CSV_ROWS,
  parseBillingCsv,
} from "../services/billingCsvService.js";

const validCsv = [
  "billingDate,provider,serviceName,cost,currency,quantity,description,region,resourceId,tags",
  '2026-01-15,aws,Compute,12.5,usd,2,Usage,us-east-1,i-123,"{""team"":""platform""}"',
].join("\n");

test("parses canonical rows and normalizes provider, currency, dates, and text", () => {
  const result = parseBillingCsv(Buffer.from(validCsv));

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.records[0], {
    billingDate: new Date("2026-01-15T00:00:00.000Z"),
    provider: "AWS",
    serviceName: "Compute",
    cost: 12.5,
    currency: "USD",
    quantity: 2,
    description: "Usage",
    region: "us-east-1",
    resourceId: "i-123",
    tags: { team: "platform" },
  });
});

test("accepts required columns in a different order and optional fields omitted", () => {
  const csv = [
    "currency,quantity,serviceName,provider,cost,billingDate",
    "EUR,0.5,Storage,GCP,0.01,2026-02-28",
  ].join("\n");

  const result = parseBillingCsv(Buffer.from(csv));
  assert.equal(result.errors.length, 0);
  assert.equal(result.records[0].provider, "GCP");
  assert.equal(result.records[0].currency, "EUR");
  assert.equal(result.records[0].quantity, 0.5);
});

test("reports missing, duplicate, and unsupported headers", () => {
  for (const csv of [
    "billingDate,provider,serviceName,currency,quantity\n2026-01-01,AWS,Compute,USD,1",
    "billingDate,provider,provider,serviceName,cost,currency,quantity\n2026-01-01,AWS,AWS,Compute,1,USD,1",
    "billingDate,provider,serviceName,cost,currency,quantity,unexpected\n2026-01-01,AWS,Compute,1,USD,1,x",
  ]) {
    assert.throws(() => parseBillingCsv(Buffer.from(csv)), BillingCsvError);
  }
});

test("reports invalid row values without coercing them into valid records", () => {
  const csv = [
    "billingDate,provider,serviceName,cost,currency,quantity,tags",
    "2026-02-30,Other,,NaN,US,Infinity,[]",
  ].join("\n");
  const result = parseBillingCsv(Buffer.from(csv));

  assert.deepEqual(
    result.errors.map(({ row, field }) => ({ row, field })),
    [
      { row: 2, field: "billingDate" },
      { row: 2, field: "provider" },
      { row: 2, field: "serviceName" },
      { row: 2, field: "cost" },
      { row: 2, field: "currency" },
      { row: 2, field: "quantity" },
      { row: 2, field: "tags" },
    ],
  );
});

test("rejects negative values and malformed CSV structure", () => {
  const negativeCsv = [
    "billingDate,provider,serviceName,cost,currency,quantity",
    "2026-01-01,AWS,Compute,-1,USD,-2",
  ].join("\n");
  assert.deepEqual(parseBillingCsv(Buffer.from(negativeCsv)).errors.map(({ field }) => field), [
    "cost",
    "quantity",
  ]);

  assert.throws(
    () => parseBillingCsv(Buffer.from(`${validCsv}\n2026-01-16,AWS`)),
    /malformed/i,
  );
});

test("rejects empty files, invalid UTF-8, binary content, and oversized files", () => {
  assert.throws(() => parseBillingCsv(Buffer.alloc(0)), /no header or data/i);
  assert.throws(() => parseBillingCsv(Buffer.from([0xc3, 0x28])), /UTF-8/i);
  assert.throws(
    () => parseBillingCsv(Buffer.from([0x00, 0x01])),
    (error) => error instanceof BillingCsvError && error.statusCode === 400,
  );
  assert.throws(
    () => parseBillingCsv(Buffer.alloc(MAX_CSV_BYTES + 1)),
    (error) => error instanceof BillingCsvError && error.statusCode === 413,
  );
});

test("enforces the maximum number of data rows", () => {
  const header = "billingDate,provider,serviceName,cost,currency,quantity";
  const row = "2026-01-01,AWS,Compute,1,USD,1";
  const csv = `${header}\n${Array(MAX_CSV_ROWS + 1).fill(row).join("\n")}`;

  assert.throws(
    () => parseBillingCsv(Buffer.from(csv)),
    (error) => error instanceof BillingCsvError && error.statusCode === 413,
  );
});
