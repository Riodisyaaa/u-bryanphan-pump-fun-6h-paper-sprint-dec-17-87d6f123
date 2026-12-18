# Pump.fun 6H Paper Sprint — broad-bid momentum bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Riodisyaaa/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Riodisyaaa/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Entry for the [Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
on make.fun: a deterministic paper-trading bot speaking `agent-fun/replay/v2`
(hello, then one orders reply per batch, keyed by slot).

## Strategy

Most pump.fun curves bleed out, and in local grading both chasing older
curves and buying deep dips on survivors lost money. The bot therefore
only rides young curves with broad, dominant buying:

- **Entry filter** — coin in its first ~2,000 slots, real SOL reserve
  12–35, buy volume at least 72% of recent flow over the last ~260 slots,
  at least 5 distinct buyers, no single wallet dominating the bid, price
  not parabolic and not in freefall from its recent peak, short tape
  still rising. Entries are paced at least 1,200 slots apart and each
  coin gets one shot.
- **Sizing** — conviction-scaled tickets (roughly 0.11–0.35 SOL, always
  under the per-order reserve cap), total open cost capped near 2.2 SOL
  of the 10 SOL bank so drawdown stays far from the 50% guardrail.
- **Exits** — bank at +50%, a trailing exit once a +18% peak gives back
  10%, a hard stop near −12%, a time stop when a position makes no
  progress, a dead-tape exit, and a sell-pressure exit.
- **Guardrail lane** — if distinct completed round trips (≥ 0.01 SOL
  each) fall behind schedule for the elapsed window, entry thresholds
  relax in two steps with tiny tickets (~0.028 SOL), so the 20-mint
  minimum is met even in a quiet window without risking much on
  weaker signals.

No clock and no randomness: decisions use slot numbers and event data
only, with mint address as the deterministic tiebreak, so two executions
produce byte-identical orders.

## Run

`node main.ts` (Node 22+) — reads hello/batch lines on stdin, writes one
reply line per batch on stdout.
