import { z } from "zod";

const backtestDeletionByIdsSchema = z.object({
  mode: z.enum(["daily", "intraday"]),
  ids: z.array(z.string().min(1).max(200)).min(1).max(100),
}).strict();

const backtestDeletionAllSchema = z.object({
  mode: z.enum(["daily", "intraday"]),
  all: z.literal(true),
  strategyId: z.string().min(1).max(200),
  excludeIds: z.array(z.string().min(1).max(200)).max(10_000).default([]),
}).strict();

export const backtestDeletionRequestSchema = z.union([
  backtestDeletionByIdsSchema,
  backtestDeletionAllSchema,
]);
export const backtestDeletionConfirmSchema = z.union([
  backtestDeletionByIdsSchema.extend({ token: z.string().length(64) }),
  backtestDeletionAllSchema.extend({ token: z.string().length(64) }),
]);
export type BacktestDeletionRequest = z.infer<typeof backtestDeletionRequestSchema>;
export type BacktestDeletionConfirm = z.infer<typeof backtestDeletionConfirmSchema>;
export interface BacktestDeletionPreview {
  backtestCount: number;
  configurationSearchCount: number;
  periodValidationCount: number;
  blockers: string[];
  token: string;
}
