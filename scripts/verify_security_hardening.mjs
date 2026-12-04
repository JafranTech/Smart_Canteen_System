/**
 * Security Hardening Verification Suite — Smart Canteen
 *
 * Verifies post-deployment defensive controls against test accounts:
 *   1. Server-authoritative cart pricing (rejects legacy totalAmount-only payloads)
 *   2. Forged Razorpay HMAC signature rejection
 *   3. Cross-student RLS isolation (student A cannot read other students' orders)
 *   4. Direct DB order insert/update tamper blocking
 *   5. Non-staff access rejection on verify-qr and deliver_scanned_order
 *
 * Required environment variables (for your dedicated test accounts):
 *   STUDENT_EMAIL, STUDENT_PASSWORD, STAFF_EMAIL, STAFF_PASSWORD
 */

import { createClient } from '@supabase/supabase-js'

const SUPABASE_URL =
  process.env.VITE_SUPABASE_URL || 'https://ejrtvzwfeomytbcwmmhx.supabase.co'
const SUPABASE_ANON_KEY =
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVqcnR2endmZW9teXRiY3dtbWh4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzM0Mjg1NzgsImV4cCI6MjA4OTAwNDU3OH0.SMx75xnC_C4Tp0i_YrYQgzD38wIlmSIiU78oVFDsrIE'

const STUDENT_EMAIL = process.env.STUDENT_EMAIL || ''
const STUDENT_PASSWORD = process.env.STUDENT_PASSWORD || ''
const STAFF_EMAIL = process.env.STAFF_EMAIL || ''
const STAFF_PASSWORD = process.env.STAFF_PASSWORD || ''
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || ''
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ''

async function callFn(token, fnName, body) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/${fnName}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      apikey: SUPABASE_ANON_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

async function runVerification() {
  if (!STUDENT_EMAIL || !STUDENT_PASSWORD || !STAFF_EMAIL || !STAFF_PASSWORD) {
    console.error('Set STUDENT_EMAIL, STUDENT_PASSWORD, STAFF_EMAIL, STAFF_PASSWORD (and optional ADMIN_EMAIL, ADMIN_PASSWORD) env vars.')
    process.exit(1)
  }

  const studentClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  const staffClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  let adminClient = null

  const { data: sAuth, error: sErr } = await studentClient.auth.signInWithPassword({
    email: STUDENT_EMAIL,
    password: STUDENT_PASSWORD,
  })
  if (sErr || !sAuth?.session) throw new Error(`Student login failed: ${sErr?.message}`)

  const { data: stAuth, error: stErr } = await staffClient.auth.signInWithPassword({
    email: STAFF_EMAIL,
    password: STAFF_PASSWORD,
  })
  if (stErr || !stAuth?.session) throw new Error(`Staff login failed: ${stErr?.message}`)

  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    adminClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
    const { error: admErr } = await adminClient.auth.signInWithPassword({
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    })
    if (admErr) {
      console.warn(`Admin sign-in skipped (${admErr.message}); probe row cleanup will be skipped.`)
      adminClient = null
    }
  }

  const studentToken = sAuth.session.access_token
  const studentId = sAuth.user.id
  const staffToken = stAuth.session.access_token

  let passed = 0
  let failed = 0
  const probeIdsToClean = []

  function assertCheck(name, ok, detail) {
    if (ok) {
      passed++
      console.log(`[PASS] ${name} — ${detail}`)
    } else {
      failed++
      console.error(`[FAIL] ${name} — ${detail}`)
    }
  }

  try {
    // 1. Reject totalAmount-only payload on create-razorpay-order
    const r1 = await callFn(studentToken, 'create-razorpay-order', { totalAmount: 1 })
    assertCheck(
      'Rejects client-only totalAmount',
      r1.status === 400 && !r1.data?.razorpay_order_id,
      `HTTP ${r1.status}: ${r1.data?.error}`
    )

    // 2. Reject forged HMAC signature on verify-razorpay-payment
    const r2 = await callFn(studentToken, 'verify-razorpay-payment', {
      razorpay_order_id: 'order_invalid_check',
      razorpay_payment_id: 'pay_invalid_check',
      razorpay_signature: '0'.repeat(64),
    })
    assertCheck(
      'Rejects forged payment signature',
      r2.status === 400 && !r2.data?.success,
      `HTTP ${r2.status}: ${r2.data?.error}`
    )

    // 3. Cross-student RLS isolation check
    const { data: visibleOrders, error: visErr } = await studentClient
      .from('orders')
      .select('id, student_id')
      .limit(50)
    const foreignRows = (visibleOrders || []).filter((o) => o.student_id !== studentId)
    assertCheck(
      'Student sees only own orders',
      !visErr && foreignRows.length === 0,
      visErr ? visErr.message : `checked ${visibleOrders?.length ?? 0} rows, foreign=${foreignRows.length}`
    )

    // 4. Direct DB insert tamper forced to pending + null payment fields
    const probeOrderId = crypto.randomUUID()
    const { data: inserted, error: insErr } = await studentClient
      .from('orders')
      .insert({
        id: probeOrderId,
        student_id: studentId,
        total_amount: 100,
        status: 'paid',
        qr_scanned_count: 1,
        razorpay_payment_id: 'pay_spoofed_123',
      })
      .select()
      .single()

    if (!insErr && inserted?.id) {
      probeIdsToClean.push(inserted.id)
    }

    assertCheck(
      'Student direct insert forced to pending & null payment ID',
      !insErr && inserted?.status === 'pending' && inserted?.qr_scanned_count === 0 && !inserted?.razorpay_payment_id,
      insErr ? insErr.message : `status=${inserted?.status}, payment_id=${inserted?.razorpay_payment_id}`
    )

    // 5. Student direct update on orders blocked (0 rows updated or RLS error)
    const { data: updRows, error: updErr } = await studentClient
      .from('orders')
      .update({ status: 'paid' })
      .eq('id', probeOrderId)
      .select()
    const updateBlocked = Boolean(updErr) || !updRows || updRows.length === 0
    assertCheck(
      'Student cannot update order status directly',
      updateBlocked,
      updErr ? `Blocked: ${updErr.message}` : `0 rows updated (RLS blocked)`
    )
    const { data: afterUpd } = await studentClient.from('orders').select('status').eq('id', probeOrderId).single()
    assertCheck(
      'Order status remained pending after update attempt',
      afterUpd?.status === 'pending',
      `status=${afterUpd?.status}`
    )

    // 5b. Student cannot self-promote role in profiles
    const { error: roleUpdErr } = await studentClient
      .from('profiles')
      .update({ role: 'admin' })
      .eq('id', studentId)
    assertCheck(
      'Student blocked from self-promoting profiles.role',
      Boolean(roleUpdErr),
      roleUpdErr ? `Blocked: ${roleUpdErr.message}` : 'Unexpectedly allowed role update'
    )

    // 6. Student cannot call verify-qr or deliver_scanned_order
    const r6 = await callFn(studentToken, 'verify-qr', { token: probeOrderId })
    assertCheck(
      'Student blocked from verify-qr',
      r6.status === 403 && !r6.data?.valid,
      `HTTP ${r6.status}: ${r6.data?.error}`
    )

    const { data: delivRes } = await studentClient.rpc('deliver_scanned_order', { p_order_id: probeOrderId })
    assertCheck(
      'Student blocked from deliver_scanned_order',
      delivRes && delivRes.ok === false,
      `code=${delivRes?.code}`
    )

    // 7. Staff verify-qr on invalid token rejects cleanly
    const r7 = await callFn(staffToken, 'verify-qr', { token: 'invalid-token-format' })
    assertCheck(
      'Staff verify-qr rejects invalid format',
      r7.data?.valid === false && r7.data?.reason === 'invalid_qr',
      `reason=${r7.data?.reason}`
    )

    // 8. Non-admin student blocked from stock mutation RPCs
    const { error: stockRpcErr } = await studentClient.rpc('reset_daily_stock')
    assertCheck(
      'Student blocked from reset_daily_stock RPC',
      Boolean(stockRpcErr),
      stockRpcErr ? `Blocked: ${stockRpcErr.message}` : 'Unexpectedly allowed'
    )
  } finally {
    if (adminClient && probeIdsToClean.length > 0) {
      await adminClient.from('orders').delete().in('id', probeIdsToClean)
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

runVerification().catch((err) => {
  console.error(err)
  process.exit(1)
})
