# u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) [![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/shangenb666/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) [![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/shangenb666/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

## Pyramid Dip Door (aggressive)

Broad-demand pyramid-dip bot for the pump.fun paper replay: a coin only gets
through the door with 6+ distinct buyers, 1.6+ SOL of buy flow and 0.5+ SOL
net inflow in 120 slots, no buyer over 40% of flow, creator not dumping, and
price 5–42% below its 1500-slot high. First tranche 0.35 SOL, laddered adds
on deeper dips or pyramided into strength up to 2.3 SOL across 4 main
positions (9.3 SOL max exposure), fifth slot reserved for 0.02 SOL guardrail
probes pacing toward 32 coins. Hard stop −20%, take-profit halves at
+40%/+100%, 28% trailing stop, demand-fade and time exits, entries halted at
18% drawdown and everything exited at 30%. Vetoes: thin reserve, single-buyer
dominance, sell-heavy tape, creator selling, one huge sell, collapsed price.

## How to run

```sh
node main.ts
```

Speaks `agent-fun/replay/v2` on stdin/stdout via the vendored SDK shim
(`vendor/makefun-bot.ts`, copied unchanged from the kit). Deterministic: no
clock, randomness, or environment reads. Node 22.18+; no dependencies.

MIT licensed — see `LICENSE`.
