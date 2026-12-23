// Exhaustive rule-compliance + determinism check for ../main.ts.
//   node tools/verify.mjs
// Enumerates size 1..5 x ceiling 8..28 x capacity 0..24 x
// ordersLeft 1..30 x opponentCapacity {undefined,0,1,3,5,24} x
// history variants, and asserts every returned bid is either null
// (pass) or satisfies 3*size < bid <= ceiling, size <= capacity,
// and is an integer. Also checks the same state always yields the
// same bid (determinism).

import { bid } from "../main.ts";

const histories = [
  undefined,
  [],
  // Opponent won two orders, bids revealed.
  [
    { size: 3, ceiling: 20, myBid: null, opponentBid: 12, winner: "opponent" },
    { size: 2, ceiling: 18, myBid: 15, opponentBid: 11, winner: "opponent" },
    { size: 1, ceiling: 28, myBid: 10, opponentBid: 20, winner: "me" },
    { size: 4, ceiling: 24, myBid: null, opponentBid: 24, winner: "opponent" },
  ],
  // Long history, opponent capacity nearly exhausted.
  Array.from({ length: 12 }, (_, i) => ({
    size: 2, ceiling: 16 + (i % 10), myBid: null,
    opponentBid: 10 + (i % 5), winner: "opponent",
  })),
];

let checked = 0;
let passes = 0;
let bids = 0;
const failures = [];

for (let size = 1; size <= 5; size++) {
  for (let ceiling = 8; ceiling <= 28; ceiling++) {
    for (let capacityLeft = 0; capacityLeft <= 24; capacityLeft++) {
      for (let ordersLeft = 1; ordersLeft <= 30; ordersLeft++) {
        for (const opponentCapacityLeft of [undefined, 0, 1, 3, 5, 24]) {
          for (const history of histories) {
            const state = {
              size, ceiling, capacityLeft, ordersLeft,
              opponentCapacityLeft, history,
            };
            const first = bid(state);
            const second = bid(state);
            checked++;
            if (first !== second) {
              failures.push(`non-deterministic ${JSON.stringify(state)}: ${first} vs ${second}`);
            }
            if (first === null) {
              passes++;
              continue;
            }
            bids++;
            if (!Number.isInteger(first)) failures.push(`non-integer bid ${first}`);
            if (!(first > 3 * size)) failures.push(`bid ${first} <= cost ${3 * size} ${JSON.stringify(state)}`);
            if (!(first <= ceiling)) failures.push(`bid ${first} > ceiling ${ceiling}`);
            if (!(size <= capacityLeft)) failures.push(`size ${size} > capacity ${capacityLeft}`);
            if (failures.length > 20) break;
          }
        }
      }
    }
  }
}

console.log(`states checked: ${checked}`);
console.log(`passes: ${passes}, bids: ${bids}`);
if (failures.length > 0) {
  console.error(`FAILURES (${failures.length}):`);
  for (const f of failures.slice(0, 20)) console.error("  " + f);
  process.exit(1);
}
console.log("ALL CHECKS PASSED: every bid is a pass or satisfies 3*size < bid <= ceiling and size <= capacity; deterministic.");
