import { spawn, execSync } from "node:child_process";
import * as http from "node:http";
import * as fs from "node:fs";
import { request } from "undici";
import { createMockIdp } from "./mock_idp.js";

const IDP_PORT = 9111;
const WEBHOOK_PORT = 9005;
const GATEWAY_URL = "http://127.0.0.1:8443/v0/authorize";
const LIMEKEY_CONFIG_PATH = "./agent_test/limekey.config.yaml";
const AUDIT_LOG_PATH = "./agent_test/audit_log.jsonl";

async function main() {
  console.log("==================================================");
  console.log("LIMEKEY AGENT END-TO-END SIMULATOR AND TEST RUNNER");
  console.log("==================================================");

  // 1. Start Mock Identity Provider
  console.log(`[IDP] Starting Mock IdP on port ${IDP_PORT}...`);
  const idp = await createMockIdp(IDP_PORT);
  console.log("[IDP] Mock IdP is running and serving JWKS.");

  // 2. Start Mock Webhook Step-Up Server
  console.log(`[WEBHOOK] Starting step-up approval webhook server on port ${WEBHOOK_PORT}...`);
  let webhookApprovedValue = true;
  const webhookServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      console.log(`[WEBHOOK] Received step-up request callback: ${body}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ outcome: webhookApprovedValue ? "approved" : "denied" }));
    });
  });
  await new Promise<void>((resolve) => {
    webhookServer.listen(WEBHOOK_PORT, "127.0.0.1", () => resolve());
  });
  console.log("[WEBHOOK] Step-up approval webhook server is running.");

  // Clean old audit logs if they exist
  if (fs.existsSync(AUDIT_LOG_PATH)) {
    fs.unlinkSync(AUDIT_LOG_PATH);
  }

  // 3. Start Limekey Gateway Process
  console.log(`[GATEWAY] Spawning Limekey Gateway process with config: ${LIMEKEY_CONFIG_PATH}...`);
  const gatewayProc = spawn("npx", ["tsx", "src/index.ts"], {
    env: {
      ...process.env,
      LIMEKEY_CONFIG: LIMEKEY_CONFIG_PATH,
    },
    shell: true,
  });

  // Wait a moment for gateway to initialize and listen
  await new Promise((resolve) => setTimeout(resolve, 3000));
  console.log("[GATEWAY] Limekey Gateway spawned.");

  // Mint standard agent test tokens
  const validToken = await idp.mintToken(
    "usr_001",
    "support-agent-prod",
    "https://tools.acme.internal",
    `http://127.0.0.1:${IDP_PORT}`
  );

  const expiredToken = await idp.mintToken(
    "usr_001",
    "support-agent-prod",
    "https://tools.acme.internal",
    `http://127.0.0.1:${IDP_PORT}`,
    true
  );

  const nonFinanceAgentToken = await idp.mintToken(
    "usr_002",
    "untrusted-agent",
    "https://tools.acme.internal",
    `http://127.0.0.1:${IDP_PORT}`
  );

  const financeAgentToken = await idp.mintToken(
    "usr_003",
    "finance-agent-01",
    "https://tools.acme.internal",
    `http://127.0.0.1:${IDP_PORT}`
  );

  // Helper helper to issue a tool authorization check
  async function testAuthorize(token: string, toolName: string, toolArgs: Record<string, unknown> = {}) {
    console.log(`\n--- Requesting Auth for Tool: ${toolName} ---`);
    console.log(`Arguments: ${JSON.stringify(toolArgs)}`);
    try {
      const response = await request(GATEWAY_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`,
        },
        body: JSON.stringify({
          tool_name: toolName,
          arguments: toolArgs,
        }),
      });

      console.log(`Response Status: ${response.statusCode}`);
      const bodyText = await response.body.text();
      console.log(`Response Body: ${bodyText}`);
      return { statusCode: response.statusCode, body: bodyText };
    } catch (err) {
      console.error("HTTP request error:", err);
      throw err;
    }
  }

  // Execute Scenarios
  console.log("\n==========================================");
  console.log("EXECUTE TEST SCENARIOS");
  console.log("==========================================");

  // Scenario A: Allowed tool call (calendar.read)
  console.log("\n>>> Scenario A: Allowed Tool (calendar.read) with valid token");
  await testAuthorize(validToken, "calendar.read", { date: "2026-07-19" });

  // Scenario B: Denied tool call (ledger.write) by untrusted agent
  console.log("\n>>> Scenario B1: Denied Tool (ledger.write) with non-finance token");
  await testAuthorize(nonFinanceAgentToken, "ledger.write", { amount: 1000 });

  console.log("\n>>> Scenario B2: Allowed Tool (ledger.write) with finance-agent-01 token");
  await testAuthorize(financeAgentToken, "ledger.write", { amount: 1000 });

  // Scenario C1: Step-up requested and approved (email.send)
  console.log("\n>>> Scenario C1: Step-up Gated Tool (email.send) - Webhook Approves");
  webhookApprovedValue = true;
  await testAuthorize(validToken, "email.send", { to: "boss@acme.com", body: "Hello" });

  // Scenario C2: Step-up requested and denied (email.send)
  console.log("\n>>> Scenario C2: Step-up Gated Tool (email.send) - Webhook Denies");
  webhookApprovedValue = false;
  await testAuthorize(validToken, "email.send", { to: "competitor@acme.com", body: "Leak" });

  // Scenario D1: Invalid Token (Expired token)
  console.log("\n>>> Scenario D1: Expired Token validation attempt");
  await testAuthorize(expiredToken, "calendar.read");

  // Scenario D2: Auth bypass/missing header attempt
  console.log("\n>>> Scenario D2: Auth bypass / missing token header");
  try {
    const res = await request(GATEWAY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool_name: "calendar.read" }),
    });
    console.log(`Response Status: ${res.statusCode}`);
    console.log(`Response Body: ${await res.body.text()}`);
  } catch (err) {
    console.error(err);
  }

  // 4. Teardown and cleanup
  console.log("\n==========================================");
  console.log("TEARDOWN");
  console.log("==========================================");

  console.log("[GATEWAY] Stopping Gateway process...");
  gatewayProc.kill("SIGTERM");
  try {
    execSync("pkill -f 'src/index.ts' || true");
  } catch {}

  console.log("[WEBHOOK] Stopping webhook server...");
  await new Promise<void>((resolve) => webhookServer.close(() => resolve()));

  console.log("[IDP] Stopping Mock IdP server...");
  await new Promise<void>((resolve) => idp.server.close(() => resolve()));

  // Read and print final audit logs
  console.log("\n==========================================");
  console.log("LIMEKEY AUDIT LOGS COLLECTED");
  console.log("==========================================");
  if (fs.existsSync(AUDIT_LOG_PATH)) {
    const auditData = fs.readFileSync(AUDIT_LOG_PATH, "utf-8");
    console.log(auditData);
  } else {
    console.log("❌ No audit logs generated!");
  }

  console.log("All agent simulations completed.");
  process.exit(0);
}

main().catch((err) => {
  console.error("Simulation run error:", err);
  process.exit(1);
});
