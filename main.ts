// Entry point for the Six-Hour Pump.fun Paper Trading Sprint.
//
// Run by the grader as `node /bot/main.ts` (Node 22 strips the types, no
// build step). The wire protocol lives in the vendored kit shim
// (vendor/makefun-bot.ts); the trading decisions live in strategy.ts.
//
// The bot says hello to the harness once, then answers every batch with the
// orders the strategy decides for that slot, and stops at done. Diagnostics
// go to stderr only, because stdout carries the replies.

import { runBot } from './vendor/makefun-bot.ts';
import { buildStrategy, KNOBS } from './strategy.ts';

const strategy = buildStrategy(KNOBS);

await runBot({
  onHello(state) {
    console.error(
      `hello: capital ${state.hello.capital.lamports} lamports, ` +
        `max ${state.hello.caps.max_open_positions} open positions, ` +
        `seed ${state.hello.seed}`,
    );
  },
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
