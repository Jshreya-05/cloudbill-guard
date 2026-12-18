import { createHash } from "node:crypto";
import mongoose from "mongoose";
import BillingImport from "../models/BillingImport.js";
import BillingRecord from "../models/BillingRecord.js";
import validateBillingRecordsAgainstImport from "./billingRecordValidationService.js";
import { BillingCsvError, parseBillingCsv } from "./billingCsvService.js";

const PROVIDERS = new Map([
  ["aws", "AWS"],
  ["azure", "Azure"],
  ["gcp", "GCP"],
]);
const MAX_STORED_VALIDATION_ERRORS = 1000;

export class BillingImportError extends Error {
  constructor(message, statusCode = 500, code = "BILLING_IMPORT_FAILED", errors = []) {
    super(message);
    this.name = "BillingImportError";
    this.statusCode = statusCode;
    this.code = code;
    this.errors = errors;
  }
}

function parsePeriodDate(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }

  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

function normalizeFileName(value) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  return value.trim().split(/[\\/]/).pop();
}

function validationError(row, field, message) {
  return {
    ...(Number.isInteger(row) && row > 0 ? { row } : {}),
    ...(typeof field === "string" && field ? { field } : {}),
    message,
  };
}

function normalizeParserErrors(errors) {
  return errors.map((error) =>
    validationError(
      error.row,
      error.field,
      typeof error.message === "string" ? error.message : "The row is invalid.",
    ),
  );
}

function boundValidationErrors(errors) {
  if (errors.length <= MAX_STORED_VALIDATION_ERRORS) {
    return errors;
  }
  return [
    ...errors.slice(0, MAX_STORED_VALIDATION_ERRORS - 1),
    validationError(
      null,
      "validationErrors",
      "Additional validation errors were omitted; correct the reported rows and retry.",
    ),
  ];
}

function mongooseValidationErrors(error, row) {
  const details = Object.values(error?.errors ?? {});
  if (details.length === 0) {
    return [validationError(row, "record", "Billing record is invalid.")];
  }
  return details.map((detail) =>
    validationError(
      row,
      detail.path,
      detail.name === "ValidatorError" && typeof detail.message === "string"
        ? detail.message
        : "Value is invalid.",
    ),
  );
}

function isDuplicateImportError(error) {
  if (error?.code !== 11000) {
    return false;
  }
  return (
    Object.hasOwn(error.keyPattern ?? {}, "sourceFileHash") ||
    error.index === "uniq_completed_import_provider_period_hash" ||
    error.message?.includes("uniq_completed_import_provider_period_hash")
  );
}

function isTransactionUnavailable(error) {
  return (
    error?.code === 20 ||
    error?.code === 303 ||
    /transactions? (?:are|is) not supported|transaction numbers are only allowed|replica set/i.test(
      error?.message ?? "",
    )
  );
}

function createImportDocument(Model, data, session) {
  return Model.create([data], { session }).then(([document]) => document);
}

export function createBillingImportService({
  BillingImportModel = BillingImport,
  BillingRecordModel = BillingRecord,
  startSession = () => mongoose.startSession(),
  parseCsv = parseBillingCsv,
  validateRecords = validateBillingRecordsAgainstImport,
} = {}) {
  async function importBillingCsv({
    buffer,
    originalFileName,
    provider: requestedProvider,
    billingPeriodStart: requestedPeriodStart,
    billingPeriodEnd: requestedPeriodEnd,
    parsedCsv,
  }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new BillingImportError("A non-empty CSV file is required.", 400, "INVALID_FILE");
    }

    const fileName = normalizeFileName(originalFileName);
    const provider =
      typeof requestedProvider === "string"
        ? PROVIDERS.get(requestedProvider.trim().toLowerCase())
        : null;
    const billingPeriodStart = parsePeriodDate(requestedPeriodStart);
    const billingPeriodEnd = parsePeriodDate(requestedPeriodEnd);
    if (!fileName || !provider || !billingPeriodStart || !billingPeriodEnd) {
      throw new BillingImportError(
        "A filename, supported provider, and valid billing-period dates are required.",
        400,
        "INVALID_IMPORT_METADATA",
      );
    }
    if (billingPeriodEnd < billingPeriodStart) {
      throw new BillingImportError(
        "Billing-period end must be on or after its start.",
        400,
        "INVALID_IMPORT_PERIOD",
      );
    }

    const sourceFileHash = createHash("sha256").update(buffer).digest("hex");
    let csv = parsedCsv;
    let parserErrors = [];
    if (!csv) {
      try {
        csv = parseCsv(buffer);
      } catch (error) {
        if (!(error instanceof BillingCsvError)) {
          throw error;
        }
        parserErrors = error.errors.length > 0
          ? normalizeParserErrors(error.errors)
          : [validationError(null, "file", error.message)];
        csv = { records: [], errors: [] };
      }
    }

    if (
      !csv ||
      !Array.isArray(csv.records) ||
      !Array.isArray(csv.errors)
    ) {
      throw new BillingImportError("Parsed CSV data is invalid.", 400, "INVALID_CSV_DATA");
    }
    const records = csv.records;
    const errors = [...parserErrors, ...normalizeParserErrors(csv.errors)];
    const firstCurrency = records.find(
      (record) => typeof record.currency === "string" && /^[A-Z]{3}$/i.test(record.currency),
    )?.currency?.toUpperCase();

    let session;
    try {
      session = await startSession();
    } catch (error) {
      if (isTransactionUnavailable(error)) {
        throw new BillingImportError(
          "MongoDB transactions are required for billing imports.",
          503,
          "TRANSACTIONS_UNAVAILABLE",
        );
      }
      throw new BillingImportError(
        "Billing import could not start a database transaction.",
        500,
        "BILLING_IMPORT_PERSISTENCE_FAILED",
      );
    }
    if (!session || typeof session.withTransaction !== "function") {
      await session?.endSession?.();
      throw new BillingImportError(
        "MongoDB transactions are required for billing imports.",
        503,
        "TRANSACTIONS_UNAVAILABLE",
      );
    }

    let result;
    try {
      await session.withTransaction(async () => {
        const importDocument = await createImportDocument(BillingImportModel, {
          originalFileName: fileName,
          provider,
          status: errors.length === 0 ? "processing" : "failed",
          recordCount: 0,
          totalCost: 0,
          ...(firstCurrency ? { currency: firstCurrency } : {}),
          billingPeriodStart,
          billingPeriodEnd,
          sourceFileHash,
          validationErrors: [],
        }, session);

        const validatedDocuments = [];
        const fingerprints = new Map();
        records.forEach((record, index) => {
          const row = index + 2;
          const document = new BillingRecordModel({
            ...record,
            billingImport: importDocument._id,
          });
          validatedDocuments.push(
            document.validate().then(() => {
              const fingerprint = document.duplicateFingerprint;
              if (!fingerprint) {
                errors.push(validationError(row, "record", "Billing record is invalid."));
                return;
              }
              const firstRow = fingerprints.get(fingerprint);
              if (firstRow !== undefined) {
                errors.push(
                  validationError(row, "record", `Duplicate of row ${firstRow}.`),
                );
                return;
              }
              fingerprints.set(fingerprint, row);
              validatedDocuments[index] = document;
            }).catch((error) => {
              errors.push(...mongooseValidationErrors(error, row));
              validatedDocuments[index] = null;
            }),
          );
        });
        await Promise.all(validatedDocuments.filter((entry) => entry instanceof Promise));

        const relationshipErrors = validateRecords(
          {
            provider,
            currency: firstCurrency,
            billingPeriodStart,
            billingPeriodEnd,
          },
          records,
        );
        relationshipErrors.forEach(({ recordIndex, field, message }) => {
          errors.push(
            validationError(
              Number.isInteger(recordIndex) ? recordIndex + 2 : null,
              field,
              message,
            ),
          );
        });

        if (errors.length > 0) {
          importDocument.status = "failed";
          importDocument.validationErrors = boundValidationErrors(errors);
          importDocument.summary = "Import validation failed; no billing records were saved.";
          await importDocument.save({ session });
          result = {
            status: "failed",
            billingImport: importDocument,
            validationErrors: importDocument.validationErrors,
          };
          return;
        }

        const validDocuments = validatedDocuments.filter(
          (document) => document && typeof document.validate === "function",
        );
        const totalCost = records.reduce((sum, record) => sum + record.cost, 0);
        if (!Number.isFinite(totalCost)) {
          importDocument.status = "failed";
          importDocument.validationErrors = [
            validationError(null, "totalCost", "Total cost must be finite."),
          ];
          importDocument.summary = "Import validation failed; no billing records were saved.";
          await importDocument.save({ session });
          result = {
            status: "failed",
            billingImport: importDocument,
            validationErrors: importDocument.validationErrors,
          };
          return;
        }

        await BillingRecordModel.insertMany(
          validDocuments.map((document) => document.toObject({ depopulate: true })),
          { session, ordered: true },
        );
        importDocument.recordCount = validDocuments.length;
        importDocument.totalCost = totalCost;
        importDocument.status = "completed";
        importDocument.summary = `Imported ${validDocuments.length} billing records.`;
        await importDocument.save({ session });
        result = { status: "completed", billingImport: importDocument };
      });
      return result;
    } catch (error) {
      if (isDuplicateImportError(error)) {
        throw new BillingImportError(
          "A completed import already exists for this provider, period, and file.",
          409,
          "DUPLICATE_IMPORT",
        );
      }
      if (isTransactionUnavailable(error)) {
        throw new BillingImportError(
          "MongoDB transactions are required for billing imports.",
          503,
          "TRANSACTIONS_UNAVAILABLE",
        );
      }
      throw new BillingImportError(
        "Billing import could not be persisted. No records were committed.",
        500,
        "BILLING_IMPORT_PERSISTENCE_FAILED",
      );
    } finally {
      await session.endSession();
    }
  }

  async function listImports({ page = 1, limit = 20 } = {}) {
    const pageNumber = Number(page);
    const pageSize = Number(limit);
    if (
      !Number.isInteger(pageNumber) ||
      pageNumber < 1 ||
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 100
    ) {
      throw new BillingImportError(
        "Page must be positive and limit must be between 1 and 100.",
        400,
        "INVALID_PAGINATION",
      );
    }

    const [imports, total] = await Promise.all([
      BillingImportModel.find()
        .sort({ uploadedAt: -1, _id: -1 })
        .skip((pageNumber - 1) * pageSize)
        .limit(pageSize)
        .lean(),
      BillingImportModel.countDocuments(),
    ]);
    return { imports, page: pageNumber, limit: pageSize, total };
  }

  async function getImportById(id) {
    if (!mongoose.isValidObjectId(id)) {
      return null;
    }
    return BillingImportModel.findById(id).lean();
  }

  return { importBillingCsv, listImports, getImportById };
}

export const billingImportService = createBillingImportService();
export default billingImportService;
