// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import test from "node:test";
import { startServer, studioCookie } from "./helpers.js";

/** What only an administrator may do. Written by hand on purpose: a route whose guard is lowered, or a new one, has to be changed here too. */
const ADMIN_ONLY: readonly string[] = [
  "DELETE /api/v1/admin/apps/:app",
  "POST /api/v1/admin/apps/upload",
  "GET /api/v1/admin/backup",
  "DELETE /api/v1/admin/backup/restore",
  "POST /api/v1/admin/backup/restore",
  "PUT /api/v1/admin/backup",
  "POST /api/v1/admin/backup/run",
  "POST /api/v1/admin/backup/verify",
  "GET /api/v1/admin/console",
  "GET /api/v1/admin/console/jobs/:id",
  "POST /api/v1/admin/console/jobs/:id/cancel",
  "POST /api/v1/admin/console/lock",
  "POST /api/v1/admin/console/run",
  "POST /api/v1/admin/console/unlock",
  "POST /api/v1/admin/enrolment-code",
  "GET /api/v1/admin/files",
  "GET /api/v1/admin/files/:id",
  "PUT /api/v1/admin/files/:id",
  "GET /api/v1/admin/firewall",
  "POST /api/v1/admin/firewall/field-http",
  "POST /api/v1/admin/firmware/jobs",
  "GET /api/v1/admin/firmware/jobs/:id",
  "POST /api/v1/admin/firmware/probe",
  "GET /api/v1/admin/firmware/releases/:kind",
  "GET /api/v1/admin/firmware/rollout",
  "PUT /api/v1/admin/firmware/rollout",
  "GET /api/v1/admin/firmware/screen-push",
  "POST /api/v1/admin/firmware/screen-push",
  "GET /api/v1/admin/firmware/screen-push/:id",
  "GET /api/v1/admin/firmware/store",
  "POST /api/v1/admin/firmware/store/:id/archive",
  "POST /api/v1/admin/firmware/store/:id/restore",
  "GET /api/v1/admin/firmware/store/:id/download",
  "POST /api/v1/admin/firmware/store/scan",
  "POST /api/v1/admin/firmware/store/uploads",
  "POST /api/v1/admin/firmware/uploads",
  "GET /api/v1/admin/incident",
  "POST /api/v1/admin/incident/verify",
  "GET /api/v1/admin/installation",
  "POST /api/v1/admin/installation",
  "GET /api/v1/admin/lan-ca",
  "POST /api/v1/admin/lan-ca",
  "GET /api/v1/admin/machine-update",
  "POST /api/v1/admin/machine-update/apply",
  "GET /api/v1/admin/machine-update/jobs/:id",
  "POST /api/v1/admin/machine-update/preview",
  "GET /api/v1/admin/maintenance/jobs/:id",
  "GET /api/v1/admin/maintenance/staging",
  "PUT /api/v1/admin/maintenance/staging",
  "GET /api/v1/admin/maintenance/status",
  "GET /api/v1/admin/mqtt/accounts",
  "POST /api/v1/admin/mqtt/accounts",
  "DELETE /api/v1/admin/mqtt/accounts/:user",
  "GET /api/v1/admin/mqtt/relays",
  "POST /api/v1/admin/mqtt/relays/:kind",
  "GET /api/v1/admin/node-panels",
  "DELETE /api/v1/admin/node-panels/:id",
  "PUT /api/v1/admin/node-panels/:id",
  "POST /api/v1/admin/node-panels/:id/fingerprint",
  "POST /api/v1/admin/node-panels/:id/ticket",
  "GET /api/v1/admin/nodes/:id/token",
  "POST /api/v1/admin/nodes/provision",
  "POST /api/v1/admin/nodes/settings",
  "GET /api/v1/admin/notifications",
  "POST /api/v1/admin/notifications/test",
  "GET /api/v1/admin/remote",
  "POST /api/v1/admin/remote/ddns/update",
  "POST /api/v1/admin/remote/ddns/remove",
  "POST /api/v1/admin/remote/ddns/setup",
  "GET /api/v1/admin/remote/tls",
  "POST /api/v1/admin/remote/wireguard/peers",
  "DELETE /api/v1/admin/remote/wireguard/peers/:name",
  "GET /api/v1/admin/remote/wireguard/peers/:name",
  "POST /api/v1/admin/remote/wireguard/setup",
  "GET /api/v1/admin/services",
  "POST /api/v1/admin/services/:id/:action",
  "GET /api/v1/admin/status",
  "POST /api/v1/admin/system/check",
  "POST /api/v1/admin/system/upgrade",
  "POST /api/v1/admin/system/reboot",
  "GET /api/v1/admin/system/auto-updates",
  "PUT /api/v1/admin/system/auto-updates",
  "GET /api/v1/admin/update-bundle",
  "POST /api/v1/admin/update-bundle/install",
  "POST /api/v1/admin/update-bundle/upload",
  "GET /api/v1/admin/updates",
  "POST /api/v1/admin/updates",
  "POST /api/v1/admin/updates/:id/rollback",
  "DELETE /api/v1/admin/updates/history",
  "DELETE /api/v1/alarm-audio/sounds/:source",
  "PUT /api/v1/alarm-audio/sounds/:source",
  "POST /api/v1/alarm/command",
  "GET /api/v1/alarm/duress-log",
  "PUT /api/v1/alarm/modes",
  "PUT /api/v1/alarm/profiles",
  "GET /api/v1/alarm/zone-feed/key/:node",
  "PUT /api/v1/alarm/zone-links",
  "GET /api/v1/audit",
  "GET /api/v1/audit/verify",
  "DELETE /api/v1/cameras/:id",
  "PUT /api/v1/cameras/:id/count-lines",
  "PUT /api/v1/cameras/:id/detection-zones",
  "PUT /api/v1/cameras/:id/ignore-zones",
  "POST /api/v1/cameras/configure",
  "PUT /api/v1/capture-settings",
  "GET /api/v1/diagnostics/tokens",
  "POST /api/v1/diagnostics/tokens",
  "DELETE /api/v1/diagnostics/tokens/:id",
  "PUT /api/v1/electrical/balance",
  "PUT /api/v1/electrical/load-shedding",
  "POST /api/v1/electrical/switch",
  "DELETE /api/v1/history",
  "POST /api/v1/ignore-proposals/:id",
  "DELETE /api/v1/media",
  "DELETE /api/v1/network/devices/:id",
  "DELETE /api/v1/network/devices/:id/login",
  "PUT /api/v1/network/devices/:id/login",
  "DELETE /api/v1/node-health/:id",
  "POST /api/v1/nodes/:id/control",
  "GET /api/v1/nodes/:id/diagnostics",
  "GET /api/v1/nodes/:id/diagnostics/log",
  "GET /api/v1/nodes/:id/diagnostics/package",
  "POST /api/v1/nodes/control",
  "GET /api/v1/nodes/control/operations",
  "GET /api/v1/nodes/control/operations/:id",
  "PUT /api/v1/notices",
  "GET /api/v1/presence",
  "GET /api/v1/push/status",
  "GET /api/v1/remote/check",
  "GET /api/v1/security/lan-ca",
  "GET /api/v1/security/settings",
  "PUT /api/v1/security/settings",
  "GET /api/v1/solar/battery-campaigns",
  "POST /api/v1/solar/battery-campaigns",
  "POST /api/v1/solar/battery-campaigns/:id/cancel",
  "POST /api/v1/solar/battery-campaigns/:id/check",
  "POST /api/v1/solar/battery-campaigns/:id/execute",
  "POST /api/v1/solar/battery-campaigns/:id/finish",
  "POST /api/v1/solar/battery-campaigns/:id/retry",
  "GET /api/v1/solar/battery-ops",
  "POST /api/v1/solar/battery-ops",
  "GET /api/v1/solar/battery-ops/:id",
  "POST /api/v1/solar/battery-ops/:id/cancel",
  "POST /api/v1/solar/battery-ops/:id/execute",
  "POST /api/v1/solar/battery-ops/:id/restore",
  "POST /api/v1/solar/battery-ops/images",
  "GET /api/v1/solar/port-settings",
  "POST /api/v1/solar/port-settings",
  "GET /api/v1/system/connection",
  "PUT /api/v1/system/connection",
  "GET /api/v1/system/ingest/recording",
  "PUT /api/v1/system/ingest/recording",
  "GET /api/v1/system/ingest/recording/file",
  "GET /api/v1/users",
  "POST /api/v1/users",
  "DELETE /api/v1/users/:id",
  "PATCH /api/v1/users/:id",
  "DELETE /api/v1/users/:id/pin",
  "PUT /api/v1/users/:id/pin",
  "DELETE /api/v1/users/:id/totp",
  "DELETE /api/v1/vision/timeline",
  "DELETE /api/v1/vision/timeline/:id",
];

/** One server per caller: a caller who is not an operator spends the general request budget, and one server's budget does not hold them all. */
async function refusals(role: "nobody" | "viewer" | "operator"): Promise<string[]> {
  const running = await startServer();
  try {
    let headers: Record<string, string> = { "Content-Type": "application/json" };
    if (role !== "nobody") {
      const admin = { "Content-Type": "application/json", cookie: await studioCookie(running.base) };
      const made = await fetch(`${running.base}/api/v1/users`, { method: "POST", headers: admin, body: JSON.stringify({ username: `u-${role}`, password: `${role}-password-12345`, role }) });
      assert.equal(made.status, 201, role);
      const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: `u-${role}`, password: `${role}-password-12345` }) });
      assert.equal(login.status, 201, role);
      headers = { ...headers, cookie: (login.headers.getSetCookie()[0] ?? "").split(";")[0] };
    }
    const wrong: string[] = [];
    for (const route of ADMIN_ONLY) {
      const [method, pattern] = route.split(" ");
      const answer = await fetch(`${running.base}${pattern.replace(/:[A-Za-z_]+/g, "x")}`, { method, headers, ...(method === "GET" ? {} : { body: "{}" }) });
      await answer.arrayBuffer();
      if (answer.status !== (role === "nobody" ? 401 : 403)) wrong.push(`${role} ${route}: got ${answer.status}`);
    }
    return wrong;
  } finally { await running.stop(); }
}

test("every administrator route refuses no session, a viewer and an operator", async () => {
  for (const role of ["nobody", "viewer", "operator"] as const) assert.deepEqual(await refusals(role), []);
});

test("the list above names every route that only an administrator is let into", async () => {
  const running = await startServer();
  try {
    const found: string[] = [];
    const walk = (stack: any[]): void => {
      for (const layer of stack) {
        if (layer.route && !Array.isArray(layer.route.path)) {   // the proxy of a node panel takes every method: it is not one of these routes
          if (layer.route.stack.some((item: any) => item.handle.name === "requireAdmin")) for (const method of Object.keys(layer.route.methods)) found.push(`${method.toUpperCase()} ${layer.route.path}`);
        } else if (layer.handle?.stack) walk(layer.handle.stack);
      }
    };
    walk((running.app.express as any).router.stack);
    assert.deepEqual(found.sort(), [...ADMIN_ONLY].sort());
  } finally { await running.stop(); }
});
