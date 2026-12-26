/**
 * The one place the store listings live, for new code. (Older components still
 * hard-code the same two URLs: store-buttons, header, checkout, ticket promo.)
 */
export const APP_STORE_URL = 'https://apps.apple.com/ph/app/hanghut-social-hangouts/id6764278827'
export const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.hanghut.hanghut'

/**
 * Play forwards `referrer` to the installed app through the Play Install
 * Referrer API, so an influencer code survives the install on Android.
 * The App Store has no equivalent, so iOS gets the plain link.
 */
export function playStoreUrl(ref?: string | null): string {
    if (!ref) return `${PLAY_STORE_URL}&pcampaignid=web_share`
    const referrer = `utm_source=hanghut_web&utm_medium=app_link&utm_campaign=${ref}`
    return `${PLAY_STORE_URL}&referrer=${encodeURIComponent(referrer)}`
}

export type AppPlatform = 'ios' | 'android' | 'other'

/**
 * Server-side guess from the User-Agent. iPadOS Safari pretends to be a Mac,
 * so an iPad lands on 'other' here; the /app page fixes that in the browser.
 */
export function platformFromUserAgent(ua: string | null | undefined): AppPlatform {
    if (!ua) return 'other'
    if (/iPhone|iPad|iPod/i.test(ua)) return 'ios'
    if (/Android/i.test(ua)) return 'android'
    return 'other'
}
