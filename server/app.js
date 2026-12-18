import express from "express";
import helmet from "helmet";
import { createBillingImportRouter } from "./routes/billingImportRoutes.js";
import { billingImportService } from "./services/billingImportService.js";

export function createApp(service = billingImportService) {
  const app = express();
  app.use(helmet());
  app.use("/api/billing-imports", createBillingImportRouter(service));

  app.use((_request, response) => {
    response.status(404).json({
      success: false,
      error: { code: "NOT_FOUND", message: "Route not found." },
    });
  });

  app.use((error, _request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }

    let statusCode = 500;
    let code = "INTERNAL_SERVER_ERROR";
    let message = "An unexpected server error occurred.";
    let details;

    if (error?.name === "BillingCsvError") {
      statusCode = error.statusCode;
      code = statusCode === 413 ? "CSV_TOO_LARGE" : "INVALID_CSV";
      message = error.message;
      details = error.errors.length > 0 ? error.errors : undefined;
    } else if (error?.name === "MulterError") {
      statusCode = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
      code = statusCode === 413 ? "CSV_TOO_LARGE" : "INVALID_UPLOAD";
      message =
        statusCode === 413
          ? "CSV file exceeds the upload size limit."
          : "Upload does not meet the allowed file and field limits.";
    } else if (error?.name === "BillingImportError") {
      statusCode = error.statusCode;
      code = error.code;
      message = error.message;
      details = error.errors.length > 0 ? error.errors : undefined;
    } else if (statusCode === 500) {
      console.error("Unhandled billing API error:", error?.name ?? "Error");
    }

    response.status(statusCode).json({
      success: false,
      error: {
        code,
        message,
        ...(details ? { details } : {}),
      },
    });
  });

  return app;
}

export default createApp;
