import type { AnyOperation } from "../operation.ts";
import { accountOperations } from "./accounts.ts";
import { insightOperations } from "./insights.ts";
import { integrationOperations } from "./integrations.ts";
import { organizationOperations } from "./organizations.ts";
import { planOperations } from "./plans.ts";
import { providerOperations } from "./providers.ts";
import { systemOperations } from "./system.ts";
import { sharingOperations } from "./sharing.ts";
import { taskOperations } from "./tasks.ts";
import { webEditorOperations } from "./web-editor.ts";

/** Every administrative operation, served by both the management API and the admin dashboard. */
export const OPERATIONS: AnyOperation[] = [
  ...accountOperations,
  ...organizationOperations,
  ...planOperations,
  ...integrationOperations,
  ...providerOperations,
  ...systemOperations,
  ...insightOperations,
  ...taskOperations,
  ...sharingOperations,
  ...webEditorOperations,
];
