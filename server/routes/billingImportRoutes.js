import { Router } from "express";
import { createBillingImportController } from "../controllers/billingImportController.js";
import receiveBillingCsv from "../middleware/uploadMiddleware.js";

export function createBillingImportRouter(service) {
  const router = Router();
  const controller = createBillingImportController(service);

  router.post("/", receiveBillingCsv, controller.upload);
  router.get("/", controller.list);
  router.get("/:id", controller.detail);

  return router;
}

export default createBillingImportRouter;
