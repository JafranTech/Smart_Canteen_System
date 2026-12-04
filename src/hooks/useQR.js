import { useState, useCallback } from 'react'
import { supabase } from '../lib/supabase.js'

export function useQR() {
  const [isVerifying, setIsVerifying] = useState(false)
  const [isDelivering, setIsDelivering] = useState(false)

  const verifyQR = useCallback(async (scannedToken, staffId) => {
    setIsVerifying(true)
    try {
      const trimmed = (scannedToken || '').trim()
      if (!trimmed) {
        return { valid: false, reason: 'invalid_qr' }
      }

      // Invoke server-side Edge Function for secure verification, atomic scan-lock, and fraud logging
      const { data, error } = await supabase.functions.invoke('verify-qr', {
        body: { token: trimmed, staffId },
      })

      if (error) {
        let parsed = data
        if (!parsed && error.context) {
          try {
            parsed = await error.context.json()
          } catch {}
        }
        console.error('[useQR] verify-qr function error:', error)
        return {
          valid: false,
          reason: parsed?.reason || 'invalid_qr',
          message: parsed?.message,
          lockedByName: parsed?.lockedByName,
          order: parsed?.order,
        }
      }

      return data || { valid: false, reason: 'invalid_qr' }
    } catch (err) {
      console.error('[useQR] verifyQR failed:', err)
      return { valid: false, reason: 'invalid_qr' }
    } finally {
      setIsVerifying(false)
    }
  }, [])

  const deliverOrder = useCallback(async (orderId) => {
    setIsDelivering(true)
    try {
      // Atomic server-side transition via Postgres RPC
      const { data, error } = await supabase.rpc('deliver_scanned_order', {
        p_order_id: orderId,
      })

      if (error) {
        throw new Error(error.message)
      }

      if (!data?.ok) {
        throw new Error(data?.message || 'Unable to confirm delivery.')
      }

      return data.order
    } catch (err) {
      console.error('[useQR] deliverOrder failed:', err)
      throw new Error(err.message || 'Something went wrong finishing delivery.')
    } finally {
      setIsDelivering(false)
    }
  }, [])

  const releaseScanLock = useCallback(async (orderId) => {
    if (!orderId) return false
    try {
      const { data, error } = await supabase.rpc('release_qr_scan_lock', {
        p_order_id: orderId,
      })
      if (error) {
        console.warn('[useQR] releaseScanLock warning:', error.message)
        return false
      }
      return Boolean(data)
    } catch (err) {
      console.warn('[useQR] releaseScanLock failed:', err)
      return false
    }
  }, [])

  return { verifyQR, deliverOrder, releaseScanLock, isVerifying, isDelivering }
}
