import { readFileSync } from "node:fs";
import { expectedBody } from "./gen-lib.mjs";
const raw = process.argv[2];
if (!/^\d+$/.test(raw || "")) { console.error("expected integer k"); process.exit(2); }
const k = Number(raw);
const schedule = JSON.parse(readFileSync(new URL("./schedule.json", import.meta.url), "utf8"));
console.log(expectedBody(schedule, k));
