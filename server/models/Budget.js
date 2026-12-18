import mongoose from "mongoose";

const { Schema } = mongoose;

const budgetSchema = new Schema(
  {
    month: {
      type: Number,
      required: true,
      min: 1,
      max: 12,
      validate: {
        validator: Number.isInteger,
        message: "Month must be an integer from 1 to 12.",
      },
    },
    year: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "Year must be a positive integer.",
      },
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: Number.isFinite,
        message: "Budget amount must be finite and nonnegative.",
      },
    },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      match: /^[A-Z]{3}$/,
    },
    provider: {
      type: String,
      enum: ["AWS", "Azure", "GCP", "Other"],
    },
    serviceName: {
      type: String,
      set(value) {
        if (typeof value !== "string") {
          return value;
        }

        const normalized = value.trim();
        return normalized.length > 0 ? normalized : undefined;
      },
    },
  },
  { timestamps: true },
);

budgetSchema.index(
  { year: 1, month: 1, currency: 1, provider: 1, serviceName: 1 },
  { unique: true },
);

const Budget = mongoose.models.Budget || mongoose.model("Budget", budgetSchema);

export default Budget;
