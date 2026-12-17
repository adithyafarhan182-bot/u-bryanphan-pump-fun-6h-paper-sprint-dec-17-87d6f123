# CurveSurfer — pump.fun 6H paper sprint bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/adithyafarhan182-bot/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/adithyafarhan182-bot/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123
Referral: https://make.fun/r/mgwpv082 (code `mgwpv082`)

A deterministic paper-trading bot for the `pumpfun-replay` template
(`agent-fun/replay/v2`, newline-delimited JSON on stdin/stdout). Paper money
only; it never touches a real wallet or coin.

## Strategy

Most new pump.fun coins die quietly; a few catch a wave of many distinct
buyers pushing the bonding curve up. CurveSurfer rides only those waves:

- **Entry** — a young coin (under ~30 min) whose virtual SOL reserve has
  climbed into the proven-but-not-exhausted band of the curve, with broad
  distinct-buyer participation, decayed buy flow dominating sell flow by a
  wide multiple, no creator sell, no recent whale sell, and the curve still
  near its peak rather than rolling over.
- **Sizing** — just under the harness cap of 1% of the curve's real reserve,
  so orders fill instead of failing on the cap.
- **Exit** — profit lock, trailing stop once a gain is armed, hard stop,
  staleness timeout that frees the slot, and a maximum hold. A mint is never
  re-entered after one ride.
- **Guardrail insurance** — if the window is more than half gone and the bot
  is short of the 20-coin round-trip minimum, breadth thresholds loosen so
  the entry still qualifies.

No randomness, no clock reads, no network: the same batches in produce the
same orders out, byte for byte.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
