const SUPPORTED_PROVIDERS = new Set(["AWS", "Azure", "GCP", "Other"]);

function parseDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function validateBillingRecordsAgainstImport(billingImport, records) {
  if (
    !billingImport ||
    !SUPPORTED_PROVIDERS.has(billingImport.provider)
  ) {
    return [{
      recordIndex: null,
      field: "billingImport.provider",
      message: "A billing import with a supported provider is required.",
    }];
  }

  const periodStart = parseDate(billingImport.billingPeriodStart);
  const periodEnd = parseDate(billingImport.billingPeriodEnd);
  if (!periodStart || !periodEnd || periodEnd < periodStart) {
    return [{
      recordIndex: null,
      field: "billingImport.billingPeriod",
      message: "The billing import must have a valid billing period.",
    }];
  }

  const importCurrency =
    typeof billingImport.currency === "string"
      ? billingImport.currency.toUpperCase()
      : "";
  if (!/^[A-Z]{3}$/.test(importCurrency)) {
    return [{
      recordIndex: null,
      field: "billingImport.currency",
      message: "The billing import must have a valid currency.",
    }];
  }

  if (!Array.isArray(records)) {
    return [{
      recordIndex: null,
      field: "records",
      message: "Billing records must be provided as an array.",
    }];
  }

  const errors = [];
  records.forEach((record, recordIndex) => {
    if (record?.provider !== billingImport.provider) {
      errors.push({
        recordIndex,
        field: "provider",
        message: "Billing record provider must match its import.",
      });
    }

    if (
      typeof record?.currency !== "string" ||
      record.currency.toUpperCase() !== importCurrency
    ) {
      errors.push({
        recordIndex,
        field: "currency",
        message: "Billing record currency must match its import.",
      });
    }

    const billingDate = parseDate(record?.billingDate);
    if (!billingDate) {
      errors.push({
        recordIndex,
        field: "billingDate",
        message: "Billing record must have a valid billing date.",
      });
    } else if (billingDate < periodStart || billingDate > periodEnd) {
      errors.push({
        recordIndex,
        field: "billingDate",
        message: "Billing date must fall within the import billing period.",
      });
    }
  });

  return errors;
}

export default validateBillingRecordsAgainstImport;
