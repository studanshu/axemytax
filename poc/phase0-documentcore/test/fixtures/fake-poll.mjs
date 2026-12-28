#!/usr/bin/env node
// Records completion invocations; never touches a network.
import { appendFileSync } from "node:fs";
appendFileSync(process.env.FAKE_POLL_LOG, `${JSON.stringify(process.argv.slice(2))}\n`);
console.log(JSON.stringify({ ok: true }));
