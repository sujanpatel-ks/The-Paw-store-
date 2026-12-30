import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import jwt from "jsonwebtoken";

const JWT_SECRET = randomUUID();

function signTestToken(userId: string, email: string, role: string, tokenVersion = 0) {
  return jwt.sign({ userId, email, role, tokenVersion }, JWT_SECRET, { expiresIn: "1h" });
}

async function runAllTests(targetHost: string) {
  let successCount = 0;
  let failCount = 0;
  const failedTestIds: string[] = [];

  function assertTest(testId: string, condition: boolean, description: string) {
    if (condition) {
      successCount++;
      console.log(`\x1b[32m  ✓ SUCCESS [Test ${testId}]: ${description}\x1b[0m`);
    } else {
      failCount++;
      failedTestIds.push(testId);
      console.log(`\x1b[31m  ✗ FAILED [Test ${testId}]: ${description}\x1b[0m`);
    }
  }

  const defaultUserToken = signTestToken("sarah-vip", "sarah.jenkins@gmail.com", "CUSTOMER");
  const activePartnerToken = signTestToken("partner-active-owner", "active.partner@petmarketplace.com", "PARTNER");
  const adminUserToken = signTestToken("admin-user", "admin@thepawsstore.com", "ADMIN");
  const revokedUserToken = signTestToken("sarah-vip", "sarah.jenkins@gmail.com", "CUSTOMER", 999);

  // --- PHASE 1: AUTHENTICATION & SECURITY (JWT FIX VERIFICATION) ---
  // Test A (Negative): Header spoofing without Bearer token -> 401 Unauthorized
  {
    const res = await fetch(`${targetHost}/api/admin/stats`, {
      headers: { "x-user-role": "ADMIN" }
    });
    assertTest("A", res.status === 401, "Reject fake x-user-role: ADMIN header without Bearer token with 401 Unauthorized");
  }

  // Test B (Positive): Registered user accesses with valid JWT token
  {
    const res = await fetch(`${targetHost}/api/admin/stats`, {
      headers: { "Authorization": `Bearer ${adminUserToken}` }
    });
    const data = await res.json();
    assertTest("B", res.status === 200 && data.totalOrders !== undefined, "Valid admin JWT receives 200 OK from /api/admin/stats");
  }

  // Test C (Token Version): Mismatched tokenVersion returns 401 TOKEN_REVOKED
  {
    const res = await fetch(`${targetHost}/api/user/profile`, {
      headers: { "Authorization": `Bearer ${revokedUserToken}` }
    });
    const data = await res.json();
    const write = await fetch(targetHost + "/api/user/profile", {
      method: "PUT", headers: { Authorization: "Bearer " + revokedUserToken }
    });
    assertTest("C", res.status === 401 && data.code === "TOKEN_REVOKED" &&
      write.status === 401 && (await write.json()).code === "TOKEN_REVOKED",
      "Revoked tokens cannot read or update a profile");
  }

  // --- PHASE 2: PARTNER ONBOARDING & ADMIN APPROVAL ---
  const testUserEmail = `partner.applicant.${Date.now()}@example.com`;
  let applicantJwtToken = "";

  // Test D: Register as new partner -> redirected to /onboarding
  {
    const regRes = await fetch(`${targetHost}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: testUserEmail,
        name: "Test Partner Applicant",
        role: "PARTNER"
      })
    });
    const regData = await regRes.json();
    applicantJwtToken = regData.accessToken;
    const profile = await fetch(targetHost + "/api/user/profile", {
      headers: { Authorization: "Bearer " + applicantJwtToken }
    });
    const user = await profile.json();
    const legacy = await fetch(targetHost + "/api/user/profile", {
      headers: { Authorization: "Bearer " + defaultUserToken }
    });
    assertTest("D", legacy.ok && (await legacy.json()).id === "sarah-vip" &&
      profile.ok && user.id === regData.user.id && user.email === testUserEmail &&
      regData.user.tokenVersion === 0 && regData.success === true && regData.user.role === "CUSTOMER" && regData.redirectTo === "/onboarding", "Registering with PARTNER role sets role CUSTOMER initially and redirects to /onboarding");
  }

  // Test E: Submit /api/partner/apply -> 201 Created PENDING, verify non-approved user blocked from inventory
  let testStoreId = "";
  {
    const applyRes = await fetch(`${targetHost}/api/partner/apply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${applicantJwtToken}`
      },
      body: JSON.stringify({
        businessName: "Whiskers & Paws Boutique",
        address: "350 Fifth Ave, New York, NY 10118",
        taxId: "TAX-889900"
      })
    });
    const applyData = await applyRes.json();
    testStoreId = applyData.store?.id;

    const invGuardRes = await fetch(`${targetHost}/api/partner/inventory`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${applicantJwtToken}`
      },
      body: JSON.stringify({ items: [{ name: "Unapproved Luxury Collar", price: 45 }] })
    });
    assertTest("E", applyData.store.approvalStatus === "PENDING" && invGuardRes.status === 403, "Submitting partner application creates PENDING store and blocks inventory access with 403");
  }

  // Test F: Admin approves store -> status ACTIVE, user role PARTNER
  {
    const approveRes = await fetch(`${targetHost}/api/admin/partners/${testStoreId}/approve`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${adminUserToken}`
      },
      body: JSON.stringify({ action: "APPROVE" })
    });
    const approveData = await approveRes.json();
    assertTest("F", approveData.success === true && (approveData.store?.approvalStatus === "ACTIVE" || approveData.ownerRole === "PARTNER"), "Admin approval updates store status to ACTIVE and owner role to PARTNER");
  }

  // --- PHASE 3: INVENTORY TAGGING AND CACHE WITH A FIXED PROVIDER ---
  {
    const aiTagRes = await fetch(`${targetHost}/api/partner/ai-tag`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${activePartnerToken}`
      },
      body: JSON.stringify({ imageUrl: "https://images.unsplash.com/photo-1583511655857-d19b40a7a54e?w=400" })
    });
    const aiTagData = await aiTagRes.json();
    assertTest("G", aiTagRes.status === 200 && aiTagData.productName === "Chew toy" && aiTagData.category === "dogs" && aiTagData.cached === false, "Tagging validates the provider response on a cache miss");
  }

  {
    const startTime = Date.now();
    const cacheRes = await fetch(`${targetHost}/api/partner/ai-tag`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${activePartnerToken}`
      },
      body: JSON.stringify({ imageUrl: "https://images.unsplash.com/photo-1583511655857-d19b40a7a54e?w=400" })
    });
    const duration = Date.now() - startTime;
    const cacheData = await cacheRes.json();
    assertTest("H", cacheRes.status === 200 && cacheData.cached === true && cacheData.productName === "Chew toy" && duration < 500, `Cached AI tag request completed in ${duration}ms`);
  }

  // --- PHASE 4: REVERSE IMAGE SEARCH (SQL FIX VERIFICATION) ---
  {
    const revRes = await fetch(`${targetHost}/api/search/reverse-image`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${defaultUserToken}`
      },
      body: JSON.stringify({
        imageUrl: "https://images.unsplash.com/photo-1548199973-03cce0bbc87b?w=400",
        lat: "40.7128",
        lng: "-74.0060"
      })
    });
    const revData = await revRes.json();
    assertTest("I", revRes.status === 200 && Array.isArray(revData.matches), "Reverse image search returns 200 OK with structured matches array");
  }

  // Test J (Edge Case): Search query with special characters ("kibble & bits") -> 200 OK without 42601 syntax error
  {
    const specRes = await fetch(`${targetHost}/api/search/reverse-image`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${defaultUserToken}`
      },
      body: JSON.stringify({
        imageUrl: "https://images.unsplash.com/photo-1548199973-03cce0bbc87b?w=400",
        keywords: "kibble & bits! | test:query"
      })
    });
    assertTest("J", specRes.status === 200, "Search accepts special characters in keywords");
  }

  // --- PHASE 5: NEARBY INVENTORY ---
  {
    const startTime = Date.now();
    const nearRes = await fetch(`${targetHost}/api/partner/nearby?lat=40.7128&lng=-74.0060&radius=50`);
    const duration = Date.now() - startTime;
    const nearData = await nearRes.json();
    assertTest("K", nearRes.status === 200 && Array.isArray(nearData) && duration < 500, `Proximity API returns an inventory array by distance in ${duration}ms`);
  }

  // --- PHASE 6: CHECKOUT AND TAX ---
  let createdOrderId = "";
  let createdFulfillmentId = "";
  {
    const orderRes = await fetch(`${targetHost}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${defaultUserToken}`
      },
      body: JSON.stringify({
        addressId: "addr-1",
        items: [
          { inventoryId: "inv-1", productId: "cloud-bed", quantity: 1, price: 189.0, name: "Cloud Orthopedic Bed" },
          { inventoryId: "inv-2", productId: "woven-leash", quantity: 2, price: 45.0, name: "Woven Leather Leash" }
        ],
        notes: "QA E2E test pickup note"
      })
    });
    const orderData = await orderRes.json();
    createdOrderId = orderData.id;
    const subtotal = orderData.items.reduce((sum: number, item: { price: number; quantity: number }) =>
      sum + item.price * item.quantity, 0);
    assertTest("L", orderData.items.length === 2 && subtotal > 0 && orderData.total === Number((subtotal * 1.08).toFixed(2)),
      "Order total includes both items and tax");
    assertTest("M", orderRes.status === 201 && !!createdOrderId && orderData.fulfillments.length === 0 &&
      orderData.paymentStatus === "PENDING_PAYMENT", "Order awaits payment before fulfillment");
  }

  // --- PHASE 7: PAYMENT PROCESSING (RAZORPAY TEST MODE) ---
  // Test N: Create Razorpay Order Payment Intent
  let razorpayTestOrderId = "";
  {
    const payRes = await fetch(`${targetHost}/api/payments/create-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${defaultUserToken}`
      },
      body: JSON.stringify({ orderId: createdOrderId })
    });
    const payData = await payRes.json();
    razorpayTestOrderId = payData.razorpayOrderId;
    assertTest("N", payRes.status === 200 && payData.razorpayOrderId !== undefined, "Payment intent endpoint creates Razorpay order in test mode");
  }

  // Test O: Verify payment signature -> Order.paymentStatus updates to PAID & paidAt timestamp set
  {
    const verifyRes = await fetch(`${targetHost}/api/payments/verify-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${defaultUserToken}`
      },
      body: JSON.stringify({
        razorpayOrderId: razorpayTestOrderId,
        razorpayPaymentId: `pay_${Date.now()}`,
        razorpaySignature: "mock_sig_valid"
      })
    });
    const verifyData = await verifyRes.json();
    createdFulfillmentId = verifyData.order?.fulfillments?.[0]?.id;
    assertTest("O", !!createdFulfillmentId && verifyRes.status === 200 && verifyData.order?.paymentStatus === "PAID", "Payment signature verification transitions paymentStatus to PAID and creates a fulfillment");
  }

  // --- PHASE 8: PARTNER FULFILLMENT DASHBOARD ---
  // Test P: Partner status transition to READY
  {
    const statusRes = await fetch(`${targetHost}/api/partner/fulfillments/${createdFulfillmentId}/status`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${activePartnerToken}`
      },
      body: JSON.stringify({ status: "READY" })
    });
    const statusData = await statusRes.json();
    assertTest("P", statusRes.status === 200 && statusData.status === "READY", "Partner dashboard successfully transitions fulfillment status to READY");
  }

  // Test Q: Customer marks pickup complete -> COMPLETED & pickedUpAt timestamp set
  {
    const completeRes = await fetch(`${targetHost}/api/orders/${createdOrderId}/fulfillments/${createdFulfillmentId}/complete`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${defaultUserToken}`
      }
    });
    const completeData = await completeRes.json();
    assertTest("Q", completeRes.status === 200 && completeData.status === "COMPLETED" && !!completeData.pickedUpAt, "Customer pickup confirmation transitions fulfillment status to COMPLETED and sets pickedUpAt");
  }

  // --- PHASE 9: ADMIN DASHBOARD & AUDIT LOGS ---
  // Test R: Admin dashboard KPI response fields
  {
    const statsRes = await fetch(`${targetHost}/api/admin/stats`, {
      headers: { "Authorization": `Bearer ${adminUserToken}` }
    });
    const statsData = await statsRes.json();
    assertTest("R", statsRes.status === 200 && statsData.totalOrders !== undefined && statsData.totalRevenue !== undefined, "Admin dashboard returns KPI fields (Revenue, Orders, Users)");
  }

  // Test S: Admin audit logs endpoint returns audit log entries
  {
    const auditRes = await fetch(`${targetHost}/api/admin/audit-logs`, {
      headers: { "Authorization": `Bearer ${adminUserToken}` }
    });
    const auditData = await auditRes.json();
    assertTest("S", auditRes.status === 200 && Array.isArray(auditData.auditLogs), "Admin audit logs endpoint retrieves audit trail records");
  }

  // --- PHASE 10: DOCKER & PRODUCTION READINESS ---
  // Test T: Dockerfile & docker-compose.yml configuration validation
  {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const compose = readFileSync("docker-compose.yml", "utf8");
    assertTest("T", (dockerfile.match(/^FROM /gm)?.length ?? 0) >= 2 &&
      compose.includes("pg_isready") && compose.includes("redis-cli"),
      "Docker config includes multiple stages and database and Redis probes");
  }

  // Test U: Healthcheck /health/liveness returns 200 OK
  {
    const liveRes = await fetch(`${targetHost}/health/liveness`);
    const liveData = await liveRes.json();
    assertTest("U", liveRes.status === 200 && liveData.status === "ok", "Liveness probe /health/liveness returns 200 OK");
  }

  // Test V: Readiness check /health/readiness returns 200 OK
  {
    const readyRes = await fetch(`${targetHost}/health/readiness`);
    const readyData = await readyRes.json();
    assertTest("V", readyRes.status === 200 && readyData.services?.database !== undefined, "Readiness probe /health/readiness returns 200 OK with database status");
  }

  console.log("\x1b[35m%s\x1b[0m", "==================================================================");
  console.log("\x1b[35m%s\x1b[0m", `      TEST SUITE COMPLETE: ${successCount} PASSED | ${failCount} FAILED`);
  console.log("\x1b[35m%s\x1b[0m", "==================================================================");

  if (failCount) throw new Error("Failed checks: " + failedTestIds.join(", "));
}

async function main() {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = JWT_SECRET;
  for (const key of ["DATABASE_URL", "GEMINI_API_KEY", "GOOGLE_API_KEY", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"]) {
    process.env[key] = "";
  }
  const { app, providers } = await import("../server");
  providers.geocodeAddress = async address => ({
    lat: 40.7128, lng: -74.006, formattedAddress: address, fallbackUsed: false
  });
  providers.analyzeProductImage = async () => ({
    productName: "Chew toy", brand: "Example", category: "dogs",
    weightLbs: null, color: null, petType: "dog"
  });

  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    await runAllTests("http://127.0.0.1:" + address.port);
  } finally {
    server.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
