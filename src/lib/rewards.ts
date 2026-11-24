/* ============================================================
   Design v3.0 (§12) rewards tiers.
   The doc names tiers Silver/Gold but sets NO thresholds — the
   thresholds below are team-editable settings (rewards.tierSilverAt
   / tierGoldAt, defaults 1,000 / 5,000 lifetime Coins earned) and
   are NOT from the doc; confirm them with the user/Faheem.
   Tiers are earned from LIFETIME Coins earned (positive tx_points
   only — redeemed/refunded Coins do not count towards a tier).
============================================================ */

export type RewardTier = "Silver" | "Gold";

export function tierFor(lifetimeEarned: number, thresholds: { silverAt: number; goldAt: number }): RewardTier | null {
  if (lifetimeEarned >= thresholds.goldAt) return "Gold";
  if (lifetimeEarned >= thresholds.silverAt) return "Silver";
  return null;
}

export function nextTier(lifetimeEarned: number, thresholds: { silverAt: number; goldAt: number }): { tier: RewardTier; pointsToGo: number } | null {
  if (lifetimeEarned < thresholds.silverAt) return { tier: "Silver", pointsToGo: thresholds.silverAt - lifetimeEarned };
  if (lifetimeEarned < thresholds.goldAt) return { tier: "Gold", pointsToGo: thresholds.goldAt - lifetimeEarned };
  return null;
}
