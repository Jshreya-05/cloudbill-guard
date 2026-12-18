# Canonical billing CSV format

CloudBill Guard uses one normalized UTF-8 CSV format for AWS, Azure, and GCP. The first row contains the exact column names below; header order is flexible, but headers must be unique and unsupported columns are rejected. Each following non-empty row represents one billing record.

## Required columns

| Column | Format |
| --- | --- |
| `billingDate` | Valid ISO calendar date `YYYY-MM-DD` |
| `provider` | `AWS`, `Azure`, or `GCP` (case-insensitive; normalized to canonical spelling) |
| `serviceName` | Non-empty service name |
| `cost` | Finite decimal number greater than or equal to zero |
| `currency` | Three-letter currency code, normalized to uppercase |
| `quantity` | Finite decimal number greater than or equal to zero |

## Optional columns

| Column | Format |
| --- | --- |
| `description` | Free text |
| `usageType` | Provider-specific usage type |
| `region` | Provider region |
| `resourceId` | Provider resource identifier |
| `unit` | Unit associated with quantity |
| `tags` | JSON object whose values are strings, for example `{"team":"platform"}` |

All text is trimmed. Invalid dates, malformed numbers, negative costs/quantities, unsupported providers, invalid currencies, malformed tag JSON, invalid UTF-8, duplicate/unknown headers, and inconsistent row widths are rejected with row-level errors where applicable. Date parsing does not interpret locale-specific or partial dates. Empty rows are ignored. The upload is limited to 5 MiB and 10,000 data rows; the multipart request allows one file and at most three bounded text fields for provider and billing-period metadata.

Example:

```csv
billingDate,provider,serviceName,cost,currency,quantity,description,region,resourceId,tags
2026-01-15,AWS,Amazon EC2,12.50,USD,3,Compute usage,us-east-1,i-123456,"{""team"":""platform""}"
```

## Billing import API

The backend exposes these endpoints:

| Method and path | Description |
| --- | --- |
| `POST /api/billing-imports` | Upload one CSV and persist a validated import. |
| `GET /api/billing-imports?page=1&limit=20` | Return paginated import history. `page` is a positive integer; `limit` is 1–100. |
| `GET /api/billing-imports/:id` | Return one import's status, validation errors, totals, and summary. `:id` must be a MongoDB ObjectId. |

### Upload a CSV

Send `multipart/form-data` with a single `file` part and these text fields:
`provider` (`aws`, `azure`, or `gcp`), `billingPeriodStart`, and
`billingPeriodEnd` (both `YYYY-MM-DD`). The upload is limited to 5 MiB and
10,000 data rows. The `.csv` extension, supported content type, UTF-8 encoding,
and CSV structure are all checked; a MIME type alone is not considered proof of
CSV content.

```sh
curl -X POST http://localhost:3000/api/billing-imports \
  -F "provider=aws" \
  -F "billingPeriodStart=2026-01-01" \
  -F "billingPeriodEnd=2026-01-31" \
  -F "file=@jan.csv;type=text/csv"
```

Successful uploads return HTTP `201`:

```json
{
  "success": true,
  "data": {
    "billingImport": {
      "_id": "65b0c1a8b7c8d9e0f1a2b3c4",
      "originalFileName": "jan.csv",
      "provider": "AWS",
      "status": "completed",
      "recordCount": 1,
      "totalCost": 12.5,
      "currency": "USD",
      "summary": "Imported 1 billing records."
    }
  }
}
```

CSV syntax/upload errors return `400` (or `413` when the file is too large).
Row-level validation failures are recorded as failed imports and return `422`
with row details; no billing records are saved. A repeated completed import
with the same provider, billing period, and file content returns `409`.
Application errors use `{ "success": false, "error": { "code": "...",
"message": "..." } }`; validation responses may also include `details`.

### History and detail responses

```http
GET /api/billing-imports?page=1&limit=20
```

History returns `{ "success": true, "data": { "imports": [...],
"pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1,
"hasNextPage": false, "hasPreviousPage": false } } }`. Pagination defaults to
page 1 and 20 imports per page, with a maximum limit of 100.

```http
GET /api/billing-imports/65b0c1a8b7c8d9e0f1a2b3c4
```

The detail response includes the import summary, totals, status, and any
validation errors. It returns `400` for an invalid ObjectId and `404` when a
valid ObjectId does not identify an import.

## Backend configuration and commands

Create `server/.env` (or set environment variables in the process environment):

```dotenv
MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>/<database>
PORT=3000
```

`MONGODB_URI` is required. `PORT` is optional and defaults to `3000`; when
provided it must be between 1 and 65535. Keep credentials private and do not
commit `.env`.

From the project root, install server dependencies if needed, start the API,
and run the backend tests with:

```sh
npm install --prefix server
npm start --prefix server
npm test --prefix server
```

The server connects to MongoDB before it begins listening. Billing imports use
MongoDB transactions to keep import metadata and billing records atomic.
Transactions require a replica set or another MongoDB deployment that supports
transactions; a standalone MongoDB server is insufficient.

### Manual MongoDB Atlas transaction smoke test

1. Configure `MONGODB_URI` for a test Atlas deployment that supports
   transactions and set `PORT` if needed.
2. Start the server and confirm it begins listening only after connecting.
3. Upload a small valid CSV with matching provider and billing-period fields.
4. Confirm the response is completed and `GET /api/billing-imports` and
   `GET /api/billing-imports/:id` report the expected record count and totals.
5. Upload a CSV with a row-level validation error and confirm it returns `422`
   and does not increase the persisted billing-record count.
6. Retry the completed file and confirm the API returns `409`.

This is a manual procedure; no Atlas smoke test is claimed as completed here.
