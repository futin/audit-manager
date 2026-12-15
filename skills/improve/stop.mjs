// The loop's stop rules (spec §5): what the driver concludes after a round's PRs settle. Pure; `failed` and `stopped` are the driver's own.

/**
 * `outcome` is the loop's end (`null`: run the next round). `needsFinalAudit` marks a pending `needs-human` or `budget`: the driver runs one final
 * audit-only session and calls again with `final: true` and that `priorOutcome`; from that session only `reached` or `provisional` replaces it.
 */
export function afterRound({ round, n, maxRounds, fixCommits, final, priorOutcome }) {
  if (final) return { outcome: round.stop === "reached" || round.stop === "provisional" ? round.stop : priorOutcome, needsFinalAudit: false };
  if (round.stop === "reached" || round.stop === "provisional") return { outcome: round.stop, needsFinalAudit: false };
  if (round.stop === "needs-human") return { outcome: "needs-human", needsFinalAudit: fixCommits > 0 };
  // No fix commits: nothing to measure, so the loop ends here as stalled instead of spending rounds until budget.
  if (round.stop === "stalled" || fixCommits === 0) return { outcome: "stalled", needsFinalAudit: false };
  if (n >= maxRounds) return { outcome: "budget", needsFinalAudit: true };
  return { outcome: null, needsFinalAudit: false };
}
