#!/usr/bin/env node
import { acquireLock } from "../../lib/core.mjs";
const lock = acquireLock(process.argv[2], { staleMs: 1000 });
console.log(JSON.stringify({ acquired: lock.acquired, stolen: lock.stolen ?? false }));
if (lock.acquired) { await new Promise((r) => setTimeout(r, 2000)); lock.release(); }
