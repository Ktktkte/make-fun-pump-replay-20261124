// Pump.fun Replay Sprint — Paper Bot (v2: second-wave breakout rider).
//
// Entry point: runs the strategy in strategy.ts (DEFAULT_PARAMS) over the
// replay the harness streams on stdin, answering each batch with orders.
// Run: node main.ts

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createStrategy } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
