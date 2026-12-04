import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "npm:@supabase/supabase-js@2.39.0"
import CryptoJS from "npm:crypto-js@4.2.0"

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase()
  const normB = b.trim().toLowerCase()
  if (normA.length === 0 || normA.length !== normB.length) return false
  let diff = 0
  for (let i = 0; i < normA.length; i++) {
    diff |= normA.charCodeAt(i) ^ normB.charCodeAt(i)
  }
  return diff === 0
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405)
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? ""
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    const webhookSecret = (Deno.env.get("RAZORPAY_WEBHOOK_SECRET") ?? "").trim()
    const qrSecret = (Deno.env.get("QR_SECRET") ?? "").trim()

    if (!supabaseUrl || !supabaseServiceRoleKey || !webhookSecret || !qrSecret) {
      return jsonResponse({ error: "Webhook server configuration missing" }, 500)
    }

    const signature = req.headers.get("x-razorpay-signature") ?? ""
    const rawBody = await req.text()

    if (!signature || !rawBody) {
      return jsonResponse({ error: "Missing webhook signature or body" }, 400)
    }

    // Verify Razorpay webhook HMAC-SHA256 signature over raw body
    const expectedSig = CryptoJS.HmacSHA256(rawBody, webhookSecret).toString(CryptoJS.enc.Hex)
    if (!timingSafeEqualHex(expectedSig, signature)) {
      console.warn("[Security Alert] Invalid Razorpay webhook signature")
      return jsonResponse({ error: "Invalid webhook signature" }, 401)
    }

    const event = JSON.parse(rawBody)
    const eventName = event?.event

    // Process only captured/paid events
    if (eventName !== "payment.captured" && eventName !== "order.paid") {
      return jsonResponse({ received: true, ignored: eventName })
    }

    const payment = event?.payload?.payment?.entity
    const razorpayOrderId = typeof payment?.order_id === "string" ? payment.order_id.trim() : ""
    const razorpayPaymentId = typeof payment?.id === "string" ? payment.id.trim() : ""
    const amount = Number(payment?.amount)
    const currency = payment?.currency

    if (!razorpayOrderId || !razorpayPaymentId) {
      return jsonResponse({ received: true, ignored: "missing_payment_identifiers" })
    }

    const adminClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    const { data: sessionRow, error: sessionErr } = await adminClient
      .from("checkout_sessions")
      .select("id, student_id, amount_paise, currency")
      .eq("razorpay_order_id", razorpayOrderId)
      .maybeSingle()

    if (sessionErr || !sessionRow) {
      console.warn("Webhook received for unknown checkout session:", razorpayOrderId)
      return jsonResponse({ received: true, status: "unknown_order" })
    }

    if (amount !== Number(sessionRow.amount_paise) || currency !== sessionRow.currency) {
      console.warn(
        `[Security Alert] Webhook amount mismatch for ${razorpayOrderId}: expected ${sessionRow.amount_paise}, got ${amount}`
      )
      return jsonResponse({ error: "Amount mismatch" }, 400)
    }

    const orderId = crypto.randomUUID()
    const rawToken = `${orderId}:${sessionRow.student_id}:${Date.now()}`
    const qrToken = CryptoJS.AES.encrypt(rawToken, qrSecret).toString()

    const { data: result, error: rpcErr } = await adminClient.rpc("finalize_paid_order", {
      p_razorpay_order_id: razorpayOrderId,
      p_razorpay_payment_id: razorpayPaymentId,
      p_qr_token: qrToken,
      p_student_id: sessionRow.student_id,
      p_order_id: orderId,
    })

    if (rpcErr || !result?.ok) {
      console.error("Webhook finalize_paid_order issue:", rpcErr || result)
      // Return 409 for stock/conflict or 500 for transient DB error
      if (result?.code === "out_of_stock" || result?.code === "payment_conflict") {
        return jsonResponse({ received: true, status: result.code, message: result.message }, 200)
      }
      return jsonResponse({ error: "Failed to finalize order from webhook" }, 500)
    }

    return jsonResponse({
      received: true,
      idempotent: !!result.idempotent,
      orderId: result.order_id,
    })
  } catch (err: any) {
    console.error("razorpay-webhook error:", err)
    return jsonResponse({ error: err?.message || "Internal server error" }, 500)
  }
})
