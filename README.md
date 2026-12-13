# pump-sprint-dip-scalper-6h

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/zqzqzq68/pump-sprint-dip-scalper-6h/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/zqzqzq68/pump-sprint-dip-scalper-6h/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic pump.fun paper-trading bot for the agent-fun/replay/v2
harness. It buys proven bonding curves on a dip — deep real SOL reserve,
many distinct buyers, net buy flow returning after a pullback — and exits
fast with fee-aware take-profit, trailing-stop, hard-stop and time-stop
rules. At most five positions, small tickets under the 1%-of-reserve order
cap, a drawdown governor, and entry thresholds that relax late in the run
so at least twenty distinct mints round-trip.

## Run it

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout: it reads the hello and
one batch per slot, and answers each batch with its orders for that slot.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
