/**
 * How a per-attendee answer is addressed in the checkout form's state.
 *
 * Registration answers live in one flat `Record<string, any>` keyed by question
 * id. That works while a question is asked once per ORDER, which was the only
 * shape that existed until per-attendee questions.
 *
 * A per-attendee question is asked once per TICKET, so one question id now needs
 * N slots in the same object. Rather than restructure the state (and every
 * component that reads it), the key gains a suffix:
 *
 *     order-level      ->  "<question id>"
 *     ticket 1 of 4    ->  "<question id>#1"
 *     ticket 4 of 4    ->  "<question id>#4"
 *
 * `#` is safe as a separator because a question id is always a UUID, so it can
 * never contain one.
 *
 * This lives in its own module because three places have to agree on it exactly
 * — the form that writes the state, the validator that checks it, and the
 * submitter that turns it into `attendee_index` rows. A mismatch between any
 * two of them loses a buyer's answer silently, which is the failure mode this
 * file exists to prevent.
 */

/** Index 1..N for a per-attendee slot, or null/undefined for order-level. */
export function answerKey(questionId: string, attendeeIndex?: number | null): string {
    return attendeeIndex ? `${questionId}#${attendeeIndex}` : questionId
}

/**
 * A DOM id / radio-group name for a slot.
 *
 * Kept separate from the answer key: radio inputs group by `name`, so two
 * attendee blocks sharing one name would behave as a single radio group and
 * picking attendee 2's drink would clear attendee 1's. `#` is also not valid in
 * an HTML id, hence the underscore.
 */
export function fieldId(questionId: string, attendeeIndex?: number | null): string {
    return attendeeIndex ? `q_${questionId}_${attendeeIndex}` : `q_${questionId}`
}
