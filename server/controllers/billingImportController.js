import mongoose from "mongoose";
import {
  BillingImportError,
  billingImportService,
} from "../services/billingImportService.js";

const IMPORT_FIELDS = [
  "_id",
  "originalFileName",
  "provider",
  "status",
  "uploadedAt",
  "recordCount",
  "totalCost",
  "currency",
  "billingPeriodStart",
  "billingPeriodEnd",
  "validationErrors",
  "summary",
];

function serializeImport(importDocument) {
  const document =
    typeof importDocument?.toObject === "function"
      ? importDocument.toObject()
      : importDocument;
  if (!document || typeof document !== "object") {
    return null;
  }

  return Object.fromEntries(
    IMPORT_FIELDS
      .filter((field) => document[field] !== undefined)
      .map((field) => [
        field,
        field === "_id" ? String(document[field]) : document[field],
      ]),
  );
}

function parsePaginationValue(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) {
    return fallback;
  }
  if (
    typeof value !== "string" ||
    !/^[1-9]\d*$/.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) > maximum
  ) {
    throw new BillingImportError(
      "Page and limit must be positive integers; limit cannot exceed 100.",
      400,
      "INVALID_PAGINATION",
    );
  }
  return Number(value);
}

export function createBillingImportController(service = billingImportService) {
  return {
    async upload(request, response, next) {
      try {
        const result = await service.importBillingCsv({
          buffer: request.file.buffer,
          originalFileName: request.file.originalname,
          provider: request.body.provider,
          billingPeriodStart: request.body.billingPeriodStart,
          billingPeriodEnd: request.body.billingPeriodEnd,
          parsedCsv: request.billingCsv,
        });
        const importSummary = serializeImport(result.billingImport);

        if (result.status === "failed") {
          response.status(422).json({
            success: false,
            error: {
              code: "IMPORT_VALIDATION_FAILED",
              message: "CSV contains invalid billing records.",
              details: result.validationErrors,
            },
            data: { billingImport: importSummary },
          });
          return;
        }

        response.status(201).json({
          success: true,
          data: { billingImport: importSummary },
        });
      } catch (error) {
        next(error);
      }
    },

    async list(request, response, next) {
      try {
        const page = parsePaginationValue(request.query.page, 1);
        const limit = parsePaginationValue(request.query.limit, 20, 100);
        const result = await service.listImports({ page, limit });
        const totalPages = Math.ceil(result.total / result.limit);

        response.json({
          success: true,
          data: {
            imports: result.imports.map(serializeImport),
            pagination: {
              page: result.page,
              limit: result.limit,
              total: result.total,
              totalPages,
              hasNextPage: result.page < totalPages,
              hasPreviousPage: result.page > 1 && totalPages > 0,
            },
          },
        });
      } catch (error) {
        next(error);
      }
    },

    async detail(request, response, next) {
      try {
        if (!mongoose.isValidObjectId(request.params.id)) {
          throw new BillingImportError(
            "Import ID must be a valid MongoDB ObjectId.",
            400,
            "INVALID_IMPORT_ID",
          );
        }

        const importDocument = await service.getImportById(request.params.id);
        if (!importDocument) {
          response.status(404).json({
            success: false,
            error: {
              code: "IMPORT_NOT_FOUND",
              message: "Billing import was not found.",
            },
          });
          return;
        }

        response.json({
          success: true,
          data: { billingImport: serializeImport(importDocument) },
        });
      } catch (error) {
        next(error);
      }
    },
  };
}

export default createBillingImportController;
