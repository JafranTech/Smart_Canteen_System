import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "npm:@supabase/supabase-js@2.39.0"
import CryptoJS from "npm:crypto-js@4.2.0"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOCK_TTL_SECONDS = 60

const ORDER_SELECT = `
  *,
  profiles!orders_student_id_fkey (name, college_id),
  order_items (
    quantity,
    unit_price,
    menu_items (name, image_url)
  )
`

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  })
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
    const qrSecret = (Deno.env.get("QR_SECRET") ?? "").trim()

    if (!supabaseUrl || !supabaseServiceRoleKey || !qrSecret) {
      return jsonResponse({ error: "Server configuration error: missing credentials" }, 500)
    }

    // 1. Authenticate caller using their JWT
    const userClient = createClient(supabaseUrl, supabaseAnonKey)
    const { data: { user }, error: authError } = await userClient.auth.getUser(token)
    if (authError || !user) {
      return jsonResponse({ error: "Unauthorized: Invalid token" }, 401)
    }

    // 2. Verify caller has staff or admin role from trusted profiles table
    const adminClient = createClient(supabaseUrl, supabaseServiceRoleKey)
    const { data: profile, error: profileErr } = await adminClient
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single()

    if (profileErr || !profile || (profile.role !== "staff" && profile.role !== "admin")) {
      return jsonResponse({ error: "Forbidden: Staff or Admin role required" }, 403)
    }

    // 3. Parse request body
    const body = await req.json().catch(() => ({}))
    const scannedToken = (typeof body.token === "string" ? body.token : "").trim()
    if (!scannedToken) {
      return jsonResponse({ valid: false, reason: "invalid_qr", message: "Token is required" }, 400)
    }

    const logFraud = async (orderId: string | null, reason: string, notes: string) => {
      try {
        await adminClient.from("fraud_logs").insert({
          order_id: orderId,
          reason,
          scanned_by: user.id,
          notes,
        })
      } catch (err) {
        console.error("Failed to log fraud:", err)
      }
    }

    // 4. Decrypt token using server-side secret
    let decrypted: string | null = null
    try {
      const bytes = CryptoJS.AES.decrypt(scannedToken, qrSecret)
      decrypted = bytes.toString(CryptoJS.enc.Utf8) || null
    } catch {
      decrypted = null
    }

    let orderIdToLookup: string | null = null
    let expectedStudentId: string | null = null
    let isShortId = false

    if (decrypted) {
      const parts = decrypted.split(":")
      if (parts.length >= 1 && UUID_RE.test(parts[0])) {
        orderIdToLookup = parts[0]
        if (parts.length >= 2 && UUID_RE.test(parts[1])) {
          expectedStudentId = parts[1]
        }
      } else {
        await logFraud(null, "invalid_qr", "Decrypted payload malformed")
        return jsonResponse({ valid: false, reason: "invalid_qr" })
      }
    } else {
      const isUUID = UUID_RE.test(scannedToken)
      const isShort = /^[a-zA-Z0-9]{8}$/i.test(scannedToken)

      if (isUUID) {
        orderIdToLookup = scannedToken
      } else if (isShort) {
        isShortId = true
      } else {
        await logFraud(null, "invalid_qr", "Token decryption failed — unrecognized format")
        return jsonResponse({ valid: false, reason: "invalid_qr" })
      }
    }

    // 5. Fetch order details from database
    let order: any = null
    if (isShortId) {
      const { data: activeOrders } = await adminClient
        .from("orders")
        .select(ORDER_SELECT)
        .in("status", ["paid", "ready", "collected"])
        .order("created_at", { ascending: false })
        .limit(200)

      if (activeOrders) {
        order = activeOrders.find((o: any) => o.id.toLowerCase().startsWith(scannedToken.toLowerCase())) || null
      }
    } else if (orderIdToLookup) {
      const { data: fetchedOrder } = await adminClient
        .from("orders")
        .select(ORDER_SELECT)
        .eq("id", orderIdToLookup)
        .maybeSingle()
      order = fetchedOrder
    }

    if (!order) {
      await logFraud(null, "invalid_qr", "Order not found in database for provided token")
      return jsonResponse({ valid: false, reason: "invalid_qr" })
    }

    if (expectedStudentId && order.student_id !== expectedStudentId) {
      await logFraud(order.id, "invalid_qr", "QR payload student_id mismatch")
      return jsonResponse({ valid: false, reason: "invalid_qr" })
    }

    // 6. Atomically validate state, check expiry/replays, and claim scan lock in Postgres
    const { data: claimResult, error: claimErr } = await adminClient.rpc("claim_qr_scan", {
      p_order_id: order.id,
      p_staff_id: user.id,
      p_lock_ttl_seconds: LOCK_TTL_SECONDS,
    })

    if (claimErr || !claimResult) {
      console.error("claim_qr_scan RPC error:", claimErr)
      return jsonResponse({ valid: false, reason: "invalid_qr", error: "Verification lock failed" }, 500)
    }

    switch (claimResult.outcome) {
      case "claimed":
        return jsonResponse({
          valid: true,
          order,
          lockExpiresInSeconds: LOCK_TTL_SECONDS,
        })

      case "in_delivery":
        return jsonResponse({
          valid: false,
          reason: "in_delivery",
          message: "Order is currently in delivery stage at another counter.",
          lockedByName: claimResult.locked_by_name,
          lockedAt: claimResult.locked_at,
          order,
        })

      case "duplicate_scan":
        return jsonResponse({
          valid: false,
          reason: "duplicate_scan",
          order,
        })

      case "expired_order":
        return jsonResponse({
          valid: false,
          reason: "expired_order",
          order: { ...order, status: "cancelled" },
        })

      default:
        return jsonResponse({
          valid: false,
          reason: "invalid_qr",
          order,
        })
    }
  } catch (err: any) {
    console.error("verify-qr error:", err)
    return jsonResponse(
      { valid: false, reason: "invalid_qr", error: err?.message || "Internal server error" },
      500
    )
  }
})
