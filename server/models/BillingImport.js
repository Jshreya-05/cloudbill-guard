import mongoose from "mongoose";

const { Schema } = mongoose;

const validationErrorSchema = new Schema(
  {
    row: {
      type: Number,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Validation error row must be an integer.",
      },
    },
    field: {
      type: String,
      trim: true,
    },
    message: {
      type: String,
      required: true,
      trim: true,
    },
  },
  { _id: false },
);

const billingImportSchema = new Schema(
  {
    originalFileName: {
      type: String,
      required: true,
      trim: true,
    },
    provider: {
      type: String,
      required: true,
      enum: ["AWS", "Azure", "GCP", "Other"],
    },
    status: {
      type: String,
      enum: ["pending", "processing", "completed", "failed"],
      default: "pending",
      required: true,
    },
    uploadedAt: {
      type: Date,
      default: Date.now,
      required: true,
    },
    recordCount: {
      type: Number,
      default: 0,
      min: 0,
      validate: {
        validator: Number.isInteger,
        message: "Record count must be a nonnegative integer.",
      },
    },
    totalCost: {
      type: Number,
      default: 0,
      validate: {
        validator: Number.isFinite,
        message: "Total cost must be finite.",
      },
    },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      match: /^[A-Z]{3}$/,
    },
    billingPeriodStart: {
      type: Date,
      required: true,
    },
    billingPeriodEnd: {
      type: Date,
      required: true,
    },
    validationErrors: {
      type: [validationErrorSchema],
      default: [],
    },
    summary: {
      type: String,
      trim: true,
    },
  },
  { timestamps: true },
);

billingImportSchema.pre("validate", function validateBillingPeriod() {
  if (
    this.billingPeriodStart instanceof Date &&
    this.billingPeriodEnd instanceof Date &&
    this.billingPeriodEnd < this.billingPeriodStart
  ) {
    this.invalidate(
      "billingPeriodEnd",
      "Billing period end must be on or after its start.",
    );
  }
});

billingImportSchema.index({ status: 1, uploadedAt: -1 });
billingImportSchema.index({ provider: 1, billingPeriodStart: 1, billingPeriodEnd: 1 });

const BillingImport =
  mongoose.models.BillingImport ||
  mongoose.model("BillingImport", billingImportSchema);

export default BillingImport;
