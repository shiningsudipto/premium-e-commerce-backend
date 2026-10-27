import { Schema, model, type InferSchemaType } from "mongoose";

// Example MongoDB model: good fit for high-volume, schemaless data
// (activity logs, events, analytics) alongside relational data in Postgres.
const activityLogSchema = new Schema(
  {
    userId: { type: String, index: true },
    action: { type: String, required: true },
    metadata: { type: Schema.Types.Mixed },
  },
  { timestamps: true },
);

export type ActivityLog = InferSchemaType<typeof activityLogSchema>;

export const ActivityLogModel = model("ActivityLog", activityLogSchema);
