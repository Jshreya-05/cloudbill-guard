import path from "node:path";
import multer from "multer";
import {
  BillingCsvError,
  MAX_CSV_BYTES,
  parseBillingCsv,
} from "../services/billingCsvService.js";

const ALLOWED_MIME_TYPES = new Set([
  "text/csv",
  "application/csv",
  "application/vnd.ms-excel",
  "text/plain",
  "application/octet-stream",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_CSV_BYTES,
    files: 1,
    fields: 3,
    fieldSize: 1024,
    fieldNameSize: 64,
    parts: 4,
  },
  fileFilter(_request, file, callback) {
    if (path.extname(file.originalname).toLowerCase() !== ".csv") {
      callback(new BillingCsvError("Upload must use a .csv filename."));
      return;
    }
    if (!ALLOWED_MIME_TYPES.has(file.mimetype.toLowerCase())) {
      callback(new BillingCsvError("Upload content type is not supported."));
      return;
    }
    callback(null, true);
  },
});

export function receiveBillingCsv(request, response, next) {
  upload.single("file")(request, response, (uploadError) => {
    if (uploadError) {
      if (uploadError instanceof multer.MulterError && uploadError.code === "LIMIT_FILE_SIZE") {
        next(new BillingCsvError("CSV file exceeds the upload size limit.", [], 413));
        return;
      }
      next(uploadError);
      return;
    }

    if (!request.file) {
      next(new BillingCsvError("A CSV file is required."));
      return;
    }

    try {
      request.billingCsv = parseBillingCsv(request.file.buffer);
      next();
    } catch (error) {
      next(error);
    }
  });
}

export default receiveBillingCsv;
