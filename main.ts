// Shadow-Price Sniper — a deterministic BotArena bidding strategy.
//
// Idea in one line: capacity is the scarce resource, so every unit of it
// carries a shadow price (lambda). We only spend capacity on orders whose
// surplus density beats lambda, we shade our bid as a fraction (alpha) of
// the order's surplus, and when the opponent is out of capacity we stop
// shading entirely and bid the ceiling.
//
// No randomness, no Date, no network, no dependencies. Same state in,
// same bid out — always.

export interface OrderState {
  /** Capacity units this order needs (1..5). */
  size: number;
  /** Price ceiling in points (8..28). */
  ceiling: number;
  /** Our remaining capacity units (starts at 24). */
  capacityLeft: number;
  /** Orders remaining including this one (starts at 30). */
  ordersLeft: number;
  /** Opponent's remaining capacity, if known. */
  opponentCapacityLeft?: number;
  /** Past orders, if the arena reveals them. Used only to adapt alpha. */
  history?: HistoryEntry[];
}

export interface HistoryEntry {
  size: number;
  ceiling: number;
  myBid: number | null;
  opponentBid: number | null;
  winner: "me" | "opponent" | "none";
}

/** Cost in points per capacity unit. */
export const COST_PER_UNIT = 3;

// Tuned by deterministic parameter search over simulated duels against
// 13 opponent prototypes (see tools/simulate.mjs and README.md), then
// rounded to two decimals; rounding did not change the ranking.
export const PARAMS = {
  a0: 0.33,
  a1: 0.32,
  aMin: 0.05,
  aMax: 0.69,
  lambdaMax: 6.17,
  lambdaK: 1.05,
  lambdaMid: 0.81,
  oppBoost: 0.49,
  lastAlphaScale: 0.98,
  endClear: 0,
  adaptWindow: 7,
  adaptQuantile: 0.23,
  adaptMargin: 0.61,
  adaptTrust: 7,
  adaptRaise: 0.74,
  contestFactor: 0.85,
  adaptLower: 0,
};

/**
 * Shadow price of one capacity unit: the minimum margin per unit we
 * demand before spending capacity. It falls as capacity per remaining
 * order rises (plenty of capacity -> clear it cheaply) and rises when
 * capacity is scarce relative to the orders still to come.
 */
export function shadowPrice(capacityLeft: number, ordersLeft: number): number {
  if (capacityLeft <= 0) return Number.POSITIVE_INFINITY;
  if (ordersLeft <= 1) return 0;
  const perOrder = capacityLeft / ordersLeft;
  const x = PARAMS.lambdaK * (perOrder - PARAMS.lambdaMid);
  return PARAMS.lambdaMax / (1 + Math.exp(x));
}

/**
 * Choose a bid for one order. Returns an integer bid, or null to pass.
 * A returned bid always satisfies 3*size < bid <= ceiling and
 * size <= capacityLeft.
 */
export function bid(state: OrderState): number | null {
  const { size, ceiling, capacityLeft, ordersLeft } = state;
  const cost = COST_PER_UNIT * size;
  const surplus = ceiling - cost;

  // Hard rules: no profitable valid bid exists, or we cannot fulfil it.
  if (surplus <= 0 || size > capacityLeft || size <= 0) return null;

  const density = surplus / size; // surplus points per capacity unit
  let lambda = shadowPrice(capacityLeft, ordersLeft);
  if (PARAMS.endClear > 0 && ordersLeft <= PARAMS.endClear) {
    lambda *= ordersLeft / (PARAMS.endClear + 1);
  }

  // Opponent cannot take this order: monopoly. Bid the ceiling, but
  // still refuse orders that would burn scarce capacity for crumbs
  // unless the game is nearly over.
  // Opponent capacity: use it if given, else infer it from the sizes
  // of orders the opponent has already won (both start at 24).
  let oppCap = state.opponentCapacityLeft;
  if (oppCap === undefined && state.history) {
    oppCap = 24;
    for (const h of state.history) {
      if (h.winner === "opponent") oppCap -= h.size;
    }
  }
  if (oppCap !== undefined && oppCap < size) {
    if (density < lambda && ordersLeft > 2) return null;
    return ceiling;
  }

  // Shade fraction of surplus. Marginal orders (density near lambda)
  // get a higher alpha: if we win them they must pay for the capacity.
  // Exceptional orders get a lower alpha: secure the win, the density
  // already makes the margin per unit large.
  let alpha = PARAMS.a0 + PARAMS.a1 * (lambda / Math.max(density, 0.01));

  // A nearly-empty opponent bids cautiously or passes; shade less.
  if (oppCap !== undefined && oppCap <= 5) {
    alpha += PARAMS.oppBoost * (1 - oppCap / 6);
  }

  // Last order: unused capacity is worthless, bid to win.
  if (ordersLeft <= 1) alpha *= PARAMS.lastAlphaScale;

  // Adaptive layer: if past opponent bids are revealed, estimate their
  // shade (alpha) from recent observations. Against a high-shading
  // opponent it lets us raise alpha toward their level instead of
  // leaving margin on the table. Trust grows with observations.
  if (state.history && state.history.length >= 3) {
    const alphas: number[] = [];
    for (const h of state.history.slice(-PARAMS.adaptWindow)) {
      const hCost = COST_PER_UNIT * h.size;
      if (h.opponentBid !== null && h.ceiling > hCost) {
        const a = (h.opponentBid - hCost) / (h.ceiling - hCost);
        if (a <= 0.95) alphas.push(a); // ceiling bids are monopoly, not shade
      }
    }
    if (alphas.length >= 3) {
      alphas.sort((x, y) => x - y);
      const q =
        alphas[Math.floor(PARAMS.adaptQuantile * (alphas.length - 1))];
      const undercut = q - PARAMS.adaptMargin / surplus;
      const w = Math.min(1, alphas.length / PARAMS.adaptTrust);
      // Search result: adaptation only ever raises alpha toward a
      // high-shading opponent's level. Lowering alpha to undercut a
      // low-shading opponent wins capacity-hungry orders too early
      // and hands them the late monopoly, so adaptLower stays 0.
      const lowered =
        alpha * (1 - w) + Math.min(alpha, Math.max(undercut, 0)) * w;
      alpha =
        (PARAMS.adaptLower === 0 ? alpha : lowered) +
        (undercut > alpha ? (undercut - alpha) * w * PARAMS.adaptRaise : 0);
    }
  }

  alpha = Math.min(PARAMS.aMax, Math.max(PARAMS.aMin, alpha));

  const amount = Math.floor(cost + alpha * surplus);
  const clamped = Math.min(ceiling, Math.max(cost + 1, amount));

  // Pass thin orders: letting the opponent waste capacity on them is
  // a feature, not a bug. The contest threshold is on surplus density,
  // not on our margin — undercutting a low-shading opponent lowers
  // margin per unit, but letting them take a high-density order
  // cheaply is worse than winning it. Near the end, take what is
  // offered.
  if (density < lambda * PARAMS.contestFactor && ordersLeft > 2) return null;

  return clamped;
}

export default bid;

// ---------------------------------------------------------------------------
// Deterministic demo: a fixed set of 30 orders played twice with seats
// swapped, against a fixed halfway-to-ceiling reference bot. Prints every
// bid with its validity, then the totals. Run: node main.ts
// ---------------------------------------------------------------------------

interface DemoOrder {
  size: number;
  ceiling: number;
}

// Fixed table (no RNG): sizes 1..5, ceilings 8..28.
const DEMO_ORDERS: DemoOrder[] = [
  { size: 3, ceiling: 18 }, { size: 1, ceiling: 24 }, { size: 5, ceiling: 12 },
  { size: 2, ceiling: 20 }, { size: 4, ceiling: 26 }, { size: 1, ceiling: 9 },
  { size: 3, ceiling: 28 }, { size: 2, ceiling: 11 }, { size: 5, ceiling: 28 },
  { size: 1, ceiling: 17 }, { size: 4, ceiling: 15 }, { size: 2, ceiling: 27 },
  { size: 3, ceiling: 10 }, { size: 1, ceiling: 28 }, { size: 5, ceiling: 22 },
  { size: 2, ceiling: 14 }, { size: 4, ceiling: 28 }, { size: 3, ceiling: 21 },
  { size: 1, ceiling: 12 }, { size: 5, ceiling: 9 }, { size: 2, ceiling: 25 },
  { size: 4, ceiling: 19 }, { size: 3, ceiling: 16 }, { size: 1, ceiling: 21 },
  { size: 5, ceiling: 27 }, { size: 2, ceiling: 8 }, { size: 4, ceiling: 24 },
  { size: 3, ceiling: 25 }, { size: 1, ceiling: 15 }, { size: 2, ceiling: 22 },
];

function referenceBid(order: DemoOrder, capacityLeft: number): number | null {
  const cost = COST_PER_UNIT * order.size;
  if (order.ceiling <= cost || order.size > capacityLeft) return null;
  return Math.max(cost + 1, Math.floor((cost + order.ceiling) / 2));
}

function playDemo(mySeatPriority: boolean): void {
  let myCap = 24;
  let oppCap = 24;
  let myProfit = 0;
  let oppProfit = 0;
  let myWins = 0;
  console.log(
    `\n--- Demo game, seat priority: ${mySeatPriority ? "me" : "opponent"} ---`,
  );
  DEMO_ORDERS.forEach((order, i) => {
    const mine = bid({
      size: order.size,
      ceiling: order.ceiling,
      capacityLeft: myCap,
      ordersLeft: DEMO_ORDERS.length - i,
      opponentCapacityLeft: oppCap,
    });
    const theirs = referenceBid(order, oppCap);
    const cost = COST_PER_UNIT * order.size;
    const valid =
      mine === null ||
      (mine > cost && mine <= order.ceiling && order.size <= myCap);
    let winner = "none";
    if (mine !== null && theirs !== null) {
      if (mine < theirs) winner = "me";
      else if (theirs < mine) winner = "opponent";
      else winner = mySeatPriority ? "me" : "opponent";
    } else if (mine !== null) winner = "me";
    else if (theirs !== null) winner = "opponent";

    if (winner === "me" && mine !== null) {
      myCap -= order.size;
      myProfit += mine - cost;
      myWins += 1;
    } else if (winner === "opponent" && theirs !== null) {
      oppCap -= order.size;
      oppProfit += theirs - cost;
    }
    console.log(
      `#${String(i + 1).padStart(2, "0")} size=${order.size} ceiling=${order.ceiling} ` +
        `myBid=${mine === null ? "pass" : mine} oppBid=${theirs === null ? "pass" : theirs} ` +
        `valid=${valid} winner=${winner} myCap=${myCap} oppCap=${oppCap}`,
    );
  });
  console.log(
    `Totals: myProfit=${myProfit} oppProfit=${oppProfit} myWins=${myWins}/30 ` +
      `capacityUsed=${24 - myCap}/24`,
  );
}

// Run the demo only when executed directly, not when imported.
const invokedDirectly =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  /main\.ts$/.test(process.argv[1] ?? "");
if (invokedDirectly) {
  console.log("Shadow-Price Sniper — deterministic demo (fixed 30 orders, seats swapped)");
  playDemo(true);
  playDemo(false);
}
