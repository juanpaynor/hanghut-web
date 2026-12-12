/**
 * How an answer marked "Show on ticket" reads on the ticket page and on the
 * door scanner. One place, so the buyer and the door staff see the same words.
 */
/**
 * One answer as a buyer typed it, readable. Multiple choice is stored as a JSON
 * array string and a checkbox as "true"/"false".
 */
export function readableAnswer(raw: string): string {
    const s = (raw ?? '').trim()
    if (s === 'true') return 'Yes'
    if (s === 'false') return 'No'
    if (s.startsWith('[')) {
        try {
            const arr = JSON.parse(s)
            if (Array.isArray(arr)) return arr.map(String).join(', ')
        } catch { /* not JSON after all: show as typed */ }
    }
    return s
}

/**
 * A ticket's answers to one question. One person: the answer. A table: a tally
 * the door can hand out from at a glance ("Coke ×3 · Beer ×5"), in the order
 * the choices first appear.
 */
export function summariseAnswers(values: string[]): string {
    const readable = values.map(readableAnswer).filter(Boolean)
    if (readable.length <= 1) return readable[0] ?? ''
    const counts = new Map<string, number>()
    for (const v of readable) counts.set(v, (counts.get(v) ?? 0) + 1)
    return [...counts.entries()].map(([v, n]) => (n > 1 ? `${v} ×${n}` : v)).join(' · ')
}
