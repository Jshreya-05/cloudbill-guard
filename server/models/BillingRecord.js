import { createHash } from "node:crypto";
import mongoose from "mongoose";

const { Schema } = mongoose;

const billingRecordSchema = new Schema(
  {
    billingImport: {
      type: Schema.Types.ObjectId,
      ref: "BillingImport",
      required: true,
      immutable: true,
    },
    billingDate: {
      type: Date,
      required: true,
      index: true,
      immutable: true,
    },
    provider: {
      type: String,
      required: true,
      enum: ["AWS", "Azure", "GCP", "Other"],
      immutable: true,
    },
    serviceName: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    region: {
      type: String,
      trim: true,
      immutable: true,
    },
    usageType: {
      type: String,
      trim: true,
      immutable: true,
    },
    description: {
      type: String,
      trim: true,
      immutable: true,
    },
    resourceId: {
      type: String,
      trim: true,
      immutable: true,
    },
    quantity: {
      type: Number,
      required: true,
      min: 0,
      immutable: true,
      validate: {
        validator: Number.isFinite,
        message: "Quantity must be finite and nonnegative.",
      },
    },
    unit: {
      type: String,
      trim: true,
      immutable: true,
    },
    cost: {
      type: Number,
      required: true,
      immutable: true,
      validate: {
        validator: Number.isFinite,
        message: "Cost must be finite.",
      },
    },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      match: /^[A-Z]{3}$/,
      immutable: true,
    },
    tags: {
      type: Map,
      of: String,
      immutable: true,
    },
    duplicateFingerprint: {
      type: String,
      select: false,
      required: true,
      immutable: true,
    },
  },
  { timestamps: true },
);

billingRecordSchema.pre("validate", function setDuplicateFingerprint() {
  const tags = this.tags instanceof Map ? Object.fromEntries(this.tags) : this.tags || {};
  const canonicalTags = Object.fromEntries(
    Object.entries(tags).sort(([left], [right]) => left.localeCompare(right)),
  );
  const fingerprintFields = {
    billingDate: this.billingDate?.toISOString() ?? null,
    provider: this.provider ?? null,
    serviceName: this.serviceName ?? null,
    region: this.region ?? null,
    usageType: this.usageType ?? null,
    description: this.description ?? null,
    resourceId: this.resourceId ?? null,
    quantity: this.quantity ?? null,
    unit: this.unit ?? null,
    cost: this.cost ?? null,
    currency: this.currency ?? null,
    tags: canonicalTags,
  };

  this.duplicateFingerprint = createHash("sha256")
    .update(JSON.stringify(fingerprintFields))
    .digest("hex");
});

billingRecordSchema.index(
  { billingImport: 1, duplicateFingerprint: 1 },
  { unique: true },
);
billingRecordSchema.index({ billingImport: 1, billingDate: 1 });
billingRecordSchema.index({ provider: 1, serviceName: 1, billingDate: 1 });

const immutableFields = new Set([
  "billingImport",
  "billingDate",
  "provider",
  "serviceName",
  "region",
  "usageType",
  "description",
  "resourceId",
  "quantity",
  "unit",
  "cost",
  "currency",
  "tags",
  "duplicateFingerprint",
]);

function assertImmutableFieldsUnchanged(update) {
  if (Array.isArray(update)) {
    throw new Error("Pipeline updates are not supported for billing records.");
  }

  const updates = update && typeof update === "object" ? update : {};
  const updatedPaths = Object.entries(updates).flatMap(([operator, value]) => {
    if (!operator.startsWith("$")) {
      return [operator];
    }

    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return [operator];
    }

    return Object.keys(value);
  });
  const immutablePath = updatedPaths
    .map((path) => path.split(".")[0])
    .find((path) => immutableFields.has(path));

  if (immutablePath) {
    throw new Error(
      `Billing record field "${immutablePath}" is immutable after creation.`,
    );
  }
}

for (const operation of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "findOneAndReplace",
]) {
  billingRecordSchema.pre(operation, function rejectImmutableChanges() {
    if (operation === "replaceOne" || operation === "findOneAndReplace") {
      throw new Error("Replacement updates are not supported for billing records.");
    }

    assertImmutableFieldsUnchanged(this.getUpdate());
  });
}

billingRecordSchema.pre("bulkWrite", async function validateBulkRecordWrites(operations) {
  for (const operation of operations) {
    if (operation.updateOne || operation.updateMany || operation.replaceOne) {
      throw new Error(
        "Bulk updates and replacements are not supported for billing records.",
      );
    }

    if (operation.insertOne) {
      const document = new this(operation.insertOne.document);
      await document.validate();
      operation.insertOne.document = document.toObject({ depopulate: true });
    }
  }
});

const BillingRecord =
  mongoose.models.BillingRecord ||
  mongoose.model("BillingRecord", billingRecordSchema);

export default BillingRecord;
