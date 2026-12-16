import { z } from 'zod';

const tokenLimit = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable();
// Matches numeric(12,4), with an explicit $99,999,999.9999 upper bound.
// Money is text on the wire and in Drizzle: no binary-float or display-rounding step.
const costLimitUsd = z
  .string()
  .regex(/^\d{1,8}(?:\.\d{1,4})?$/)
  .refine((value) => /[1-9]/.test(value), 'Cost limit must be positive')
  .nullable();

export const taskBudgetLimitsSchema = z.object({ tokenLimit, costLimitUsd }).strict();
export const taskBudgetPatchSchema = taskBudgetLimitsSchema
  .partial()
  .refine(
    (value) => value.tokenLimit !== undefined || value.costLimitUsd !== undefined,
    'At least one budget limit is required',
  );
