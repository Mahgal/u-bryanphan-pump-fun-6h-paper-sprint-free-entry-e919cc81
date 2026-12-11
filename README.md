# Fresh-Launch Rug-Filter Sniper

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Mahgal/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Mahgal/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/reward.svg)

A deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/) competition: it buys fresh launches inside their first 3 slots only when they pass a rug filter (small creator buy, at most 3 early buyers, no creator sale), takes profit at +5%, cuts at −8%, and never holds past 20 slots. Paper money only; no real funds traded.

## How it works

- `main.ts` — the entrypoint the grader runs as `node /bot/main.ts`.
- `strategy.ts` — the sniper: fresh-launch entries, rug filter, fast exits.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored unchanged.

On the kit's dev window (24 h, 1222 coins) the design scores about −0.25 SOL net
against hold-cash at 0, with roughly 36–86 coins per 6 h slice and max drawdown
around 3% — the least-bleeding guardrail-passing design found, not a positive
expectation one. The final is a fresh 6 h window, so the dev number is a
reference, not a promise.
