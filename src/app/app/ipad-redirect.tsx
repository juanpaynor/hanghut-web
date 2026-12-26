'use client'

import { useEffect } from 'react'
import { APP_STORE_URL } from '@/lib/app-store-links'

/**
 * iPadOS Safari sends a Mac User-Agent, so the server can't tell an iPad from
 * a MacBook and shows it the desktop QR page. A Mac has no touch screen; an
 * iPad reports several touch points. That's the tell.
 */
export function IpadRedirect() {
    useEffect(() => {
        if (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) {
            window.location.replace(APP_STORE_URL)
        }
    }, [])
    return null
}
