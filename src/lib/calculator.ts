import {
  ReceiptItem,
  Person,
  ReceiptCharge,
  Tip,
  PersonBreakdown,
} from "@/types";

/**
 * How far each person has been rounded so far, in cents: positive means they
 * have paid more than their exact share, negative means less. Keyed by person
 * id so it can follow someone across items, charges and the tip.
 */
type RoundingDrift = Map<string, number>;

/**
 * Split `amountCents` across `ids` in proportion to `weights`.
 *
 * Every share is its exact value rounded down or up (so within 1 cent of exact,
 * and never on the wrong side of zero), and the shares sum exactly to
 * `amountCents`. Each leftover cent goes to whoever has been rounded down the
 * most so far across the whole receipt, so the cents spread over the party
 * instead of piling up on one person. Updates `drift` in place.
 */
function allocate(
  amountCents: number,
  ids: string[],
  weights: number[],
  drift: RoundingDrift
): number[] {
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  if (totalWeight === 0) return weights.map(() => 0);

  const exact = weights.map((w) => (amountCents * w) / totalWeight);
  const shares = exact.map(Math.floor);
  let leftover = amountCents - shares.reduce((a, b) => a + b, 0);

  // Only a share that was actually rounded down may take a cent back; that
  // keeps it at most the ceiling of its exact value. There are always enough
  // of them, since the leftover is the sum of their fractional parts.
  const candidates = ids
    .map((id, i) => ({
      i,
      // Quantized so float noise can't break a true tie out of index order.
      driftAfterFloor:
        Math.round(((drift.get(id) ?? 0) + shares[i] - exact[i]) * 1e6) / 1e6,
    }))
    .filter(({ i }) => shares[i] !== exact[i])
    .sort((a, b) => a.driftAfterFloor - b.driftAfterFloor || a.i - b.i);

  for (const { i } of candidates) {
    if (leftover <= 0) break;
    shares[i] += 1;
    leftover -= 1;
  }

  ids.forEach((id, i) => {
    drift.set(id, (drift.get(id) ?? 0) + shares[i] - exact[i]);
  });
  return shares;
}

/**
 * Sum every charge on the receipt.
 *
 * Charges are always cash, so this is a plain sum — there is no percent mode to
 * resolve. Only the tip has one.
 */
export function getChargesTotalCents(charges: ReceiptCharge[]): number {
  return charges.reduce((sum, charge) => sum + charge.amountCents, 0);
}

/**
 * Calculate the effective tip in cents.
 * If tip.isPercent, compute from the subtotal.
 *
 * Deliberately takes the subtotal rather than the running total: a percentage
 * tip compounding on a service charge would inflate the bill.
 */
export function getEffectiveTipCents(tip: Tip, subtotalCents: number): number {
  if (tip.isPercent) {
    return Math.round((subtotalCents * tip.percent) / 100);
  }
  return tip.cents;
}

/**
 * Calculate the overall receipt subtotal (sum of all items: qty * price).
 */
export function getSubtotalCents(items: ReceiptItem[]): number {
  return items.reduce(
    (sum, item) => sum + item.quantity * item.priceCents,
    0
  );
}

/**
 * Calculate per-person breakdowns.
 */
export function calculateBreakdowns(
  items: ReceiptItem[],
  people: Person[],
  charges: ReceiptCharge[],
  tip: Tip
): PersonBreakdown[] {
  const drift: RoundingDrift = new Map();

  // Items are split in receipt order so the rounding drift builds up the same
  // way every time the breakdown is recomputed.
  const itemShares = items.map((item) =>
    allocate(
      item.quantity * item.priceCents,
      item.assignedTo,
      item.assignedTo.map(() => 1),
      drift
    )
  );

  const breakdowns: PersonBreakdown[] = people.map((person) => {
    const personItems: PersonBreakdown["items"] = [];
    let personSubtotal = 0;

    items.forEach((item, itemIndex) => {
      const assigneeIndex = item.assignedTo.indexOf(person.id);
      if (assigneeIndex === -1) return;

      const shareCents = itemShares[itemIndex][assigneeIndex];
      personItems.push({ item, shareCents, splitCount: item.assignedTo.length });
      personSubtotal += shareCents;
    });

    return {
      person,
      items: personItems,
      subtotalCents: personSubtotal,
      chargeShares: [],
      tipShareCents: 0,
      totalCents: 0,
    };
  });

  // Compute charges and tip from assigned items only, so each person's share is
  // proportional to what they actually ordered rather than to unassigned items.
  const personIds = people.map((p) => p.id);
  const personSubtotals = breakdowns.map((b) => b.subtotalCents);
  const totalPersonSubtotal = personSubtotals.reduce((a, b) => a + b, 0);

  // Each charge is distributed independently, so every charge's shares sum
  // exactly to that charge rather than only the lumped total being exact.
  for (const charge of charges) {
    const shares = allocate(charge.amountCents, personIds, personSubtotals, drift);
    for (let i = 0; i < breakdowns.length; i++) {
      breakdowns[i].chargeShares.push({
        chargeId: charge.id,
        label: charge.label,
        shareCents: shares[i],
      });
    }
  }

  const tipShares = allocate(
    getEffectiveTipCents(tip, totalPersonSubtotal),
    personIds,
    personSubtotals,
    drift
  );

  for (let i = 0; i < breakdowns.length; i++) {
    breakdowns[i].tipShareCents = tipShares[i];
    breakdowns[i].totalCents =
      breakdowns[i].subtotalCents +
      breakdowns[i].chargeShares.reduce((s, c) => s + c.shareCents, 0) +
      tipShares[i];
  }

  return breakdowns;
}
