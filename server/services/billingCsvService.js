import { parse } from "csv-parse/sync";

export const MAX_CSV_BYTES = 5 * 1024 * 1024;
export const MAX_CSV_ROWS = 10000;

const REQUIRED_COLUMNS = [
  "billingDate",
  "provider",
  "serviceName",
  "cost",
  "currency",
  "quantity",
];
const OPTIONAL_COLUMNS = [
  "description",
  "usageType",
  "region",
  "resourceId",
  "unit",
  "tags",
];
const ALLOWED_COLUMNS = new Set([...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS]);
const PROVIDERS = new Map([
  ["aws", "AWS"],
  ["azure", "Azure"],
  ["gcp", "GCP"],
]);
const DECIMAL_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const ERROR_MESSAGES = Object.freeze({
  encoding: "CSV must be valid UTF-8 text.",
  binary: "File content is not valid CSV text.",
  empty: "CSV contains no header or data rows.",
  headers: "CSV headers are missing, duplicated, or unsupported.",
  malformed: "CSV structure is malformed.",
  fileSize: `CSV file exceeds the ${MAX_CSV_BYTES} byte limit.`,
  rowLimit: `CSV exceeds the ${MAX_CSV_ROWS} data-row limit.`,
});

export class BillingCsvError extends Error {
  constructor(message, errors = [], statusCode = 400) {
    super(message);
    this.name = "BillingCsvError";
    this.statusCode = statusCode;
    this.errors = errors;
  }
}

function decodeCsv(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new BillingCsvError(ERROR_MESSAGES.empty);
  }
  if (buffer.length > MAX_CSV_BYTES) {
    throw new BillingCsvError(ERROR_MESSAGES.fileSize, [], 413);
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new BillingCsvError(ERROR_MESSAGES.encoding);
  }
  if (text.includes("\0")) {
    throw new BillingCsvError(ERROR_MESSAGES.binary);
  }
  return text;
}

function parseTable(text) {
  let rows;
  try {
    rows = parse(text, {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
      max_record_size: 1024 * 1024,
    });
  } catch {
    throw new BillingCsvError(ERROR_MESSAGES.malformed);
  }
  if (rows.length === 0) {
    throw new BillingCsvError(ERROR_MESSAGES.empty);
  }
  return rows;
}

function parseHeaders(row) {
  const headers = row.map((header) => String(header).trim());
  const normalized = headers.map((header) => header.toLowerCase());
  const duplicate = normalized.some((header, index) => normalized.indexOf(header) !== index);
  const unsupported = headers.some((header) => !ALLOWED_COLUMNS.has(header));
  const missing = REQUIRED_COLUMNS.filter((column) => !headers.includes(column));

  if (duplicate || unsupported || missing.length > 0) {
    const errors = missing.map((field) => ({
      row: 1,
      field,
      message: "Required column is missing.",
    }));
    if (duplicate) {
      errors.push({ row: 1, field: "header", message: "Duplicate column name." });
    }
    if (unsupported) {
      errors.push({ row: 1, field: "header", message: "Unsupported column name." });
    }
    throw new BillingCsvError(ERROR_MESSAGES.headers, errors);
  }
  return headers;
}

function rowError(row, field, message) {
  return { row, field, message };
}

function parseIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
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

function parseNumber(value) {
  if (!DECIMAL_PATTERN.test(value)) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function parseTags(value) {
  if (!value) {
    return {};
  }
  let tags;
  try {
    tags = JSON.parse(value);
  } catch {
    return null;
  }
  if (
    tags === null ||
    Array.isArray(tags) ||
    typeof tags !== "object" ||
    Object.values(tags).some((tag) => typeof tag !== "string")
  ) {
    return null;
  }
  return tags;
}

function normalizeRow(rowValues, headers, rowNumber) {
  const source = Object.fromEntries(
    headers.map((header, index) => [header, String(rowValues[index] ?? "").trim()]),
  );
  const record = {};
  const errors = [];

  const billingDate = parseIsoDate(source.billingDate);
  if (!billingDate) {
    errors.push(rowError(rowNumber, "billingDate", "Use a valid YYYY-MM-DD date."));
  } else {
    record.billingDate = billingDate;
  }

  const provider = PROVIDERS.get((source.provider || "").toLowerCase());
  if (!provider) {
    errors.push(rowError(rowNumber, "provider", "Provider must be AWS, Azure, or GCP."));
  } else {
    record.provider = provider;
  }

  if (!source.serviceName) {
    errors.push(rowError(rowNumber, "serviceName", "Service name is required."));
  } else {
    record.serviceName = source.serviceName;
  }

  const cost = parseNumber(source.cost);
  if (cost === null || cost < 0) {
    errors.push(rowError(rowNumber, "cost", "Cost must be a finite nonnegative number."));
  } else {
    record.cost = cost;
  }

  const currency = source.currency.toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    errors.push(rowError(rowNumber, "currency", "Currency must be a three-letter code."));
  } else {
    record.currency = currency;
  }

  const quantity = parseNumber(source.quantity);
  if (quantity === null || quantity < 0) {
    errors.push(rowError(rowNumber, "quantity", "Quantity must be a finite nonnegative number."));
  } else {
    record.quantity = quantity;
  }

  for (const field of ["description", "usageType", "region", "resourceId", "unit"]) {
    if (source[field]) {
      record[field] = source[field];
    }
  }

  const tags = parseTags(source.tags ?? "");
  if (tags === null) {
    errors.push(rowError(rowNumber, "tags", "Tags must be a JSON object with string values."));
  } else if (Object.keys(tags).length > 0) {
    record.tags = tags;
  }

  return { record, errors };
}

export function parseBillingCsv(buffer) {
  const rows = parseTable(decodeCsv(buffer));
  const headers = parseHeaders(rows[0]);
  const dataRows = rows.slice(1);

  if (dataRows.length === 0) {
    throw new BillingCsvError(ERROR_MESSAGES.empty);
  }
  if (dataRows.length > MAX_CSV_ROWS) {
    throw new BillingCsvError(ERROR_MESSAGES.rowLimit, [], 413);
  }

  const records = [];
  const errors = [];
  dataRows.forEach((row, index) => {
    const rowNumber = index + 2;
    const { record, errors: rowErrors } = normalizeRow(row, headers, rowNumber);
    records.push(record);
    errors.push(...rowErrors);
  });

  return { headers, records, errors };
}

export default parseBillingCsv;
