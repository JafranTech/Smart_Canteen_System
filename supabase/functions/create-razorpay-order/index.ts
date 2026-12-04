import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "npm:@supabase/supabase-js@2.39.0"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_LINE_ITEMS = 50
const MAX_QTY_PER_ITEM = 50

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
    const razorpayKeyId = (Deno.env.get("RAZORPAY_KEY_ID") ?? "").trim()
    const razorpayKeySecret = (Deno.env.get("RAZORPAY_KEY_SECRET") ?? "").trim()

    if (!supabaseUrl || !supabaseServiceRoleKey || !razorpayKeyId || !razorpayKeySecret) {
      return jsonResponse({ error: "Server credentials not configured" }, 500)
    }

    // 1. Authenticate caller JWT
    const userClient = createClient(supabaseUrl, supabaseAnonKey)
    const { data: { user }, error: authError } = await userClient.auth.getUser(token)
    if (authError || !user) {
      return jsonResponse(
        { error: "Unauthorized: Invalid or expired session", authError: authError?.message },
        401
      )
    }

    // 2. Parse and strictly validate requested item IDs & quantities ONLY
    //    Any client-supplied price or totalAmount is ignored.
    const body = await req.json().catch(() => ({}))
    const rawItems = Array.isArray(body.items) ? body.items : Array.isArray(body.cartItems) ? body.cartItems : []

    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_LINE_ITEMS) {
      return jsonResponse({ error: "Cart must contain between 1 and 50 items" }, 400)
    }

    const qtyById = new Map<string, number>()
    for (const raw of rawItems) {
      const id = typeof raw?.id === "string" ? raw.id.trim() : typeof raw?.menu_item_id === "string" ? raw.menu_item_id.trim() : ""
      const qty = Number(raw?.quantity)
      if (!UUID_RE.test(id) || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_ITEM) {
        return jsonResponse({ error: "Invalid menu item ID or quantity" }, 400)
      }
      const nextQty = (qtyById.get(id) ?? 0) + qty
      if (nextQty > MAX_QTY_PER_ITEM) {
        return jsonResponse({ error: "Item quantity exceeds per-order limit" }, 400)
      }
      qtyById.set(id, nextQty)
    }

    const uniqueIds = Array.from(qtyById.keys())
    const adminClient = createClient(supabaseUrl, supabaseServiceRoleKey)

    // Ensure new-day daily stock limits are reset before validating availability
    const { error: resetErr } = await adminClient.rpc("reset_daily_stock")
    if (resetErr) {
      console.warn("reset_daily_stock warning:", resetErr)
    }

    // 3. Look up authoritative prices and live stock from PostgreSQL
    const { data: menuRows, error: menuErr } = await adminClient
      .from("menu_items")
      .select("id, name, price, stock_quantity, is_available")
      .in("id", uniqueIds)

    if (menuErr || !menuRows) {
      console.error("Failed to query menu_items:", menuErr)
      return jsonResponse({ error: "Unable to verify menu items" }, 500)
    }

    const menuMap = new Map(menuRows.map((row: any) => [row.id, row]))
    const authoritativeItems: Array<{
      menu_item_id: string
      name: string
      unit_price: number
      quantity: number
    }> = []
    let totalPaise = 0

    for (const [id, qty] of qtyById.entries()) {
      const dbItem = menuMap.get(id)
      if (!dbItem || dbItem.is_available !== true) {
        return jsonResponse({ error: "One or more items in your cart are no longer available" }, 400)
      }

      const unitPrice = Number(dbItem.price)
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        return jsonResponse({ error: `Invalid menu price configured for ${dbItem.name}` }, 500)
      }

      if (Number(dbItem.stock_quantity) < qty) {
        return jsonResponse(
          { error: `Insufficient stock for "${dbItem.name}". Only ${dbItem.stock_quantity} left.` },
          409
        )
      }

      const unitPaise = Math.round(unitPrice * 100)
      totalPaise += unitPaise * qty
      authoritativeItems.push({
        menu_item_id: dbItem.id,
        name: dbItem.name,
        unit_price: Number(unitPrice.toFixed(2)),
        quantity: qty,
      })
    }

    if (totalPaise < 100) {
      return jsonResponse({ error: "Minimum order amount is ₹1.00" }, 400)
    }

    const totalAmount = Number((totalPaise / 100).toFixed(2))

    // 4. Create Razorpay order with server-computed amount
    const basicAuth = btoa(`${razorpayKeyId}:${razorpayKeySecret}`)
    const receiptId = `canteen_${user.id.slice(0, 8)}_${Date.now()}`.slice(0, 40)

    const razorpayRes = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        "Authorization": `Basic ${basicAuth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: totalPaise,
        currency: "INR",
        receipt: receiptId,
        notes: {
          student_id: user.id,
        },
      }),
    })

    const rzpData = await razorpayRes.json()
    if (!razorpayRes.ok || !rzpData?.id) {
      console.error("Razorpay API error:", rzpData)
      return jsonResponse(
        {
          error: rzpData?.error?.description || "Failed to create Razorpay order",
          razorpay_error: rzpData?.error,
        },
        502
      )
    }

    // 5. Persist authoritative checkout session bound to razorpay_order_id
    const { error: sessionErr } = await adminClient
      .from("checkout_sessions")
      .insert({
        student_id: user.id,
        razorpay_order_id: rzpData.id,
        items: authoritativeItems,
        total_amount: totalAmount,
        amount_paise: totalPaise,
        currency: rzpData.currency || "INR",
        status: "created",
      })

    if (sessionErr) {
      console.error("Failed to store checkout_sessions row:", sessionErr)
      return jsonResponse({ error: "Failed to initialize checkout session" }, 500)
    }

    return jsonResponse({
      razorpay_order_id: rzpData.id,
      amount: rzpData.amount,
      currency: rzpData.currency,
      key_id: razorpayKeyId,
      totalAmount,
    })
  } catch (err: any) {
    console.error("create-razorpay-order error:", err)
    return jsonResponse({ error: err?.message || "Internal server error" }, 500)
  }
})
