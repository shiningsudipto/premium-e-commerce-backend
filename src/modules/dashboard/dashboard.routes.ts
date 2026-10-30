import { ApiRouter } from "../../core/http.js";
import * as dashboard from "./dashboard.service.js";

export const dashboardRouter = new ApiRouter("/v1/admin/dashboard", "Dashboard")
  .route({
    method: "get",
    path: "/",
    summary: "Today vs yesterday, active carts, work queues and alerts",
    auth: "admin",
    permission: "dashboard.read",
    handler: () => dashboard.summary(),
  })
  .route({
    method: "get",
    path: "/stream",
    summary: "Real-time dashboard: server-sent events with a fresh summary when orders, payments or stock change",
    auth: "admin",
    permission: "dashboard.read",
    flag: "realtime_dashboard",
    handler: async ({ res }) => {
      await dashboard.stream(res);
    },
  });
