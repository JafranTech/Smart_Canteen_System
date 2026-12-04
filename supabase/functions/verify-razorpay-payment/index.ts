import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "npm:@supabase/supabase-js@2.39.0"
import CryptoJS from "npm:crypto-js@4.2.0"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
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

function verifySignature(orderId: string, paymentId: string, signature: string, secret: string): boolean {
  try {
    const text = `${orderId}|${paymentId}`
    const expected = CryptoJS.HmacSHA256(text, secret).toString(CryptoJS.enc.Hex)
    return timingSafeEqualHex(expected, signature)
  } catch (e) {
    console.error("Signature verification error:", e)
    return false
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders })
  }

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader) {
      return jsonResponse({ error: "Missing Authorization header" }, 401)
    }

    const token = authHeader.replace(/^Bearer\s+/i, "").trim()
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? ""
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? ""
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    const razorpayKeyId = (Deno.env.get("RAZORPAY_KEY_ID") ?? "").trim()
    const razorpayKeySecret = (Deno.env.get("RAZORPAY_KEY_SECRET") ?? "").trim()
    const qrSecret = (Deno.env.get("QR_SECRET") ?? "").trim()

    if (!supabaseUrl || !supabaseServiceRoleKey || !razorpayKeySecret || !qrSecret) {
      return jsonResponse({ error: "Server credentials configuration missing" }, 500)
    }

    // 1. Authenticate student
    const userClient = createClient(supabaseUrl, supabaseAnonKey)
    const { data: { user }, error: authError } = await userClient.auth.getUser(token)
    if (authError || !user) {
      return jsonResponse({ error: "Unauthorized: Invalid or expired session" }, 401)
    }

    // 2. Parse only Razorpay verification fields (ignore any client cart/price fields)
    const body = await req.json().catch(() => ({}))
    const razorpay_order_id = typeof body.razorpay_order_id === "string" ? body.razorpay_order_id.trim() : ""
    const razorpay_payment_id = typeof body.razorpay_payment_id === "string" ? body.razorpay_payment_id.trim() : ""
    const razorpay_signature = typeof body.razorpay_signature === "string" ? body.razorpay_signature.trim() : ""

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return jsonResponse({ error: "Missing Razorpay verification parameters" }, 400)
    }

    // 3. Cryptographic HMAC-SHA256 signature verification
    if (!verifySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature, razorpayKeySecret)) {
      console.warn(`[Security Alert] Forged Razorpay signature detected for user ${user.id}`)
      return jsonResponse({ error: "Payment verification failed: Invalid cryptographic signature" }, 400)
    }

    const adminClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    // 4. Load authoritative checkout session bound to this Razorpay order
    const { data: sessionRow, error: sessionErr } = await adminClient
      .from("checkout_sessions")
      .select("id, student_id, amount_paise, currency, status, order_id")
      .eq("razorpay_order_id", razorpay_order_id)
      .maybeSingle()

    if (sessionErr) {
      console.error("Error fetching checkout_sessions:", sessionErr)
      return jsonResponse({ error: "Unable to verify checkout session" }, 500)
    }

    if (!sessionRow) {
      return jsonResponse({ error: "Unknown Razorpay order reference" }, 400)
    }

    if (sessionRow.student_id !== user.id) {
      return jsonResponse({ error: "Forbidden: Razorpay order belongs to another account" }, 403)
    }

    // 5. Verify actual captured/authorized payment amount and order binding directly with Razorpay API
    if (razorpayKeyId) {
      const basicAuth = btoa(`${razorpayKeyId}:${razorpayKeySecret}`)
      const rzpRes = await fetch(
        `https://api.razorpay.com/v1/payments/${encodeURIComponent(razorpay_payment_id)}`,
        {
          method: "GET",
          headers: { "Authorization": `Basic ${basicAuth}` },
        }
      )

      const rzpPayment = await rzpRes.json().catch(() => null)
      if (!rzpRes.ok || !rzpPayment?.id) {
        console.error("Razorpay payment lookup failed:", rzpPayment)
        return jsonResponse({ error: "Unable to confirm payment with gateway" }, 502)
      }

      if (rzpPayment.order_id !== razorpay_order_id) {
        return jsonResponse({ error: "Payment does not match the Razorpay order ID" }, 400)
      }

      if (Number(rzpPayment.amount) !== Number(sessionRow.amount_paise) || rzpPayment.currency !== sessionRow.currency) {
        console.warn(
          `[Security Alert] Payment amount mismatch: expected ${sessionRow.amount_paise}, got ${rzpPayment.amount}`
        )
        return jsonResponse({ error: "Paid amount does not match authoritative order total" }, 400)
      }

      if (rzpPayment.status !== "captured" && rzpPayment.status !== "authorized") {
        return jsonResponse({ error: `Payment is not completed (status: ${rzpPayment.status})` }, 402)
      }
    }

    // 6. Generate server-encrypted QR token bound to pre-allocated order UUID
    const orderId = crypto.randomUUID()
    const rawToken = `${orderId}:${user.id}:${Date.now()}`
    const qrToken = CryptoJS.AES.encrypt(rawToken, qrSecret).toString()

    // 7. Atomically validate stock, decrement stock, create order + items, and bind payment IDs
    const { data: result, error: rpcErr } = await adminClient.rpc("finalize_paid_order", {
      p_razorpay_order_id: razorpay_order_id,
      p_razorpay_payment_id: razorpay_payment_id,
      p_qr_token: qrToken,
      p_student_id: user.id,
      p_order_id: orderId,
    })

    if (rpcErr || !result) {
      console.error("finalize_paid_order RPC error:", rpcErr)
      return jsonResponse({ error: "Failed to persist verified order" }, 500)
    }

    if (!result.ok) {
      const statusMap: Record<string, number> = {
        student_mismatch: 403,
        payment_conflict: 409,
        out_of_stock: 409,
        item_unavailable: 409,
        session_not_found: 400,
        invalid_params: 400,
      }
      return jsonResponse(
        { error: result.message || "Order finalization rejected", code: result.code },
        statusMap[result.code] ?? 400
      )
    }

    return jsonResponse({
      success: true,
      idempotent: !!result.idempotent,
      orderId: result.order_id,
      qrToken: result.qr_token,
    })
  } catch (err: any) {
    console.error("verify-razorpay-payment error:", err)
    return jsonResponse({ error: err?.message || "Internal server error" }, 500)
  }
})
