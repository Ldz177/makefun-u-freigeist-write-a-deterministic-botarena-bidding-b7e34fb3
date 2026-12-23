// Deterministic simulator + parameter search for the BotArena strategy.
//
//   node tools/simulate.mjs search [seeds]   grid/random parameter search
//   node tools/simulate.mjs eval   [seeds]   evaluate ../main.ts as-is
//
// Duel model (from the bounty rules): 30 orders, size uniform 1..5,
// ceiling uniform 8..28, each bot starts with 24 capacity, cost is
// 3 points per unit, a valid bid is > 3*size, <= ceiling, and needs
// enough capacity left; lowest valid bid wins, ties go to the seat
// with priority; the same orders are replayed with seats swapped.
// Score assumed: profit = winning bid - 3*size, summed over both games.
// We also track orders won and total bid so the strategy is not tuned
// to a single scoring rule.
//
// All randomness here is a fixed-seed PRNG used only to generate test
// orders / opponent shades. The submitted strategy itself has no RNG.

const COST = 3;

// --- deterministic PRNG (mulberry32) ---------------------------------------
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function genOrders(seed) {
  const r = rng(seed * 2654435761);
  const orders = [];
  for (let i = 0; i < 30; i++) {
    orders.push({
      size: 1 + Math.floor(r() * 5),
      ceiling: 8 + Math.floor(r() * 21),
      shade: r(), // fixed per order, for Zufall-style opponents
    });
  }
  return orders;
}

// --- opponent prototypes ----------------------------------------------------
// Each returns an integer bid or null. ctx: {size, ceiling, cap, oppCap,
// ordersLeft, shade, history}
function alphaBid(alpha, { size, ceiling, cap }) {
  const cost = COST * size;
  const surplus = ceiling - cost;
  if (surplus <= 0 || size > cap) return null;
  return Math.min(ceiling, Math.max(cost + 1, Math.floor(cost + alpha * surplus)));
}

export const OPPONENTS = {
  "floor (3s+1)": (c) => alphaBid(0, c),
  "halfway-to-ceiling": (c) => alphaBid(0.5, c),
  "margin-cost+20%": (c) => {
    const cost = COST * c.size;
    if (c.ceiling <= cost || c.size > c.cap) return null;
    return Math.min(c.ceiling, Math.max(cost + 1, Math.ceil(cost * 1.2)));
  },
  "Marge-like surplus-15%": (c) => alphaBid(0.15, c),
  "surplus-30%": (c) => alphaBid(0.3, c),
  "ceiling-hugger 80%": (c) => alphaBid(0.8, c),
  "Taktik-like scarcity": (c) => {
    const density = (c.ceiling - COST * c.size) / c.size;
    if (density < 1 && c.cap < 10 && c.ordersLeft > 4) return null;
    return alphaBid(0.1 + 0.55 * (1 - c.cap / 24), c);
  },
  "Zufall-fix pseudo-random": (c) => alphaBid(0.05 + 0.6 * c.shade, c),
  "selective value 25%": (c) => {
    const density = (c.ceiling - COST * c.size) / c.size;
    const thresh = c.cap / c.ordersLeft > 0.8 ? 1 : 3;
    if (density < thresh && c.ordersLeft > 3) return null;
    return alphaBid(0.25, c);
  },
  "greedy 40%": (c) => alphaBid(0.4, c),
  "selective aggressive 15%": (c) => {
    const density = (c.ceiling - COST * c.size) / c.size;
    if (density < 2 && c.ordersLeft > 3) return null;
    return alphaBid(0.15, c);
  },
  "patient monopolist": (c) => {
    const density = (c.ceiling - COST * c.size) / c.size;
    if (c.oppCap !== undefined && c.oppCap < c.size) {
      return density < 2 && c.ordersLeft > 2 ? null : c.ceiling;
    }
    if (density < 5 && c.ordersLeft > 5) return null;
    return alphaBid(0.2, c);
  },
};

// --- parametric copy of our strategy (for search) ---------------------------
export function makeStrategy(P) {
  return function strategy(c) {
    const { size, ceiling, cap, ordersLeft, history } = c;
    let oppCap = c.oppCap;
    if (oppCap === undefined && history) {
      oppCap = 24 - history.reduce((sum, h) => sum + (h.winner === "opponent" ? h.size : 0), 0);
    }
    const cost = COST * size;
    const surplus = ceiling - cost;
    if (surplus <= 0 || size > cap || size <= 0) return null;
    const density = surplus / size;

    let lambda = 0;
    if (ordersLeft > 1 && cap > 0) {
      const perOrder = cap / ordersLeft;
      lambda = P.lambdaMax / (1 + Math.exp(P.lambdaK * (perOrder - P.lambdaMid)));
    }
    if (P.endClear && ordersLeft <= P.endClear) lambda *= ordersLeft / (P.endClear + 1);

    if (oppCap !== undefined && oppCap < size) {
      if (density < lambda && ordersLeft > 2) return null;
      return ceiling;
    }

    let alpha = P.a0 + P.a1 * (lambda / Math.max(density, 0.01));
    if (oppCap !== undefined && oppCap <= 5) alpha += P.oppBoost * (1 - oppCap / 6);
    if (ordersLeft <= 1) alpha *= P.lastAlphaScale;

    // Optional adaptive layer: if past opponent bids are revealed,
    // estimate their shade from recent observations and undercut it.
    if (P.adapt && history && history.length >= 3) {
      const alphas = [];
      for (const h of history.slice(-P.adaptWindow)) {
        const hc = COST * h.size;
        if (h.opponentBid !== null && h.ceiling > hc) {
          const a = (h.opponentBid - hc) / (h.ceiling - hc);
          if (a <= 0.95) alphas.push(a); // ceiling bids are monopoly, not shade
        }
      }
      if (alphas.length >= 3) {
        alphas.sort((x, y) => x - y);
        const q = alphas[Math.floor(P.adaptQuantile * (alphas.length - 1))];
        const undercut = q - P.adaptMargin / surplus;
        // Blend: trust adaptation more as observations accumulate.
        const w = Math.min(1, alphas.length / P.adaptTrust);
        const lowered = alpha * (1 - w) + Math.min(alpha, Math.max(undercut, 0)) * w;
        alpha = (P.adaptLower === 0 ? alpha : lowered)
          + (P.adaptRaise && undercut > alpha ? (undercut - alpha) * w * P.adaptRaise : 0);
      }
    }

    alpha = Math.min(P.aMax, Math.max(P.aMin, alpha));
    const amount = Math.min(ceiling, Math.max(cost + 1, Math.floor(cost + alpha * surplus)));
    // Contest pass rule is on density, not margin: undercutting a
    // low-shading opponent lowers margin per unit, but letting them
    // take a high-density order cheaply is worse than winning it.
    if (density < lambda * (P.contestFactor ?? 1) && ordersLeft > 2) return null;
    return amount;
  };
}

OPPONENTS["shadow-price clone (v1 params)"] = makeStrategy({
  a0: 0.24, a1: 0.1, aMin: 0.06, aMax: 0.62, lambdaMax: 4.2,
  lambdaK: 2.4, lambdaMid: 0.85, oppBoost: 0.3, lastAlphaScale: 0.55,
  endClear: 0, adapt: 0,
});

// --- duel engine -------------------------------------------------------------
// reveal: "all" opponent bids visible in history, "winner" only the
// winning bid is visible, "none" no history passed to our strategy.
export function playDuel(orders, mine, opponent, reveal = "all") {
  let total = { myProfit: 0, oppProfit: 0, myWins: 0, oppWins: 0, myBidSum: 0 };
  for (const myPriority of [true, false]) {
    let myCap = 24, oppCap = 24;
    const history = [];
    orders.forEach((o, i) => {
      const ordersLeft = orders.length - i;
      const myBid = mine({
        size: o.size, ceiling: o.ceiling, cap: myCap,
        oppCap: reveal === "blind" || reveal === "history" ? undefined : oppCap,
        ordersLeft, shade: o.shade,
        history: reveal === "none" || reveal === "blind" ? undefined : history,
      });
      const oppBid = opponent({
        size: o.size, ceiling: o.ceiling, cap: oppCap, oppCap: myCap,
        ordersLeft, shade: o.shade, history: undefined,
      });
      const cost = COST * o.size;
      let winner = "none";
      if (myBid !== null && oppBid !== null) {
        winner = myBid < oppBid ? "me" : oppBid < myBid ? "opponent"
          : myPriority ? "me" : "opponent";
      } else if (myBid !== null) winner = "me";
      else if (oppBid !== null) winner = "opponent";

      if (winner === "me") {
        myCap -= o.size; total.myProfit += myBid - cost;
        total.myWins++; total.myBidSum += myBid;
      } else if (winner === "opponent") {
        oppCap -= o.size; total.oppProfit += oppBid - cost; total.oppWins++;
      }
      history.push({
        size: o.size, ceiling: o.ceiling, myBid,
        opponentBid: reveal === "all" || reveal === "history" ? oppBid
          : winner === "opponent" ? oppBid : null,
        winner,
      });
    });
  }
  return total;
}

export function evaluate(strategy, orderSets, reveal = "all") {
  const per = {};
  let winSum = 0, diffSum = 0, profitSum = 0, nOpp = 0;
  for (const [name, opp] of Object.entries(OPPONENTS)) {
    let wins = 0, diff = 0, profit = 0, oppProfit = 0, ordersWon = 0;
    for (const orders of orderSets) {
      const r = playDuel(orders, strategy, opp, reveal);
      const d = r.myProfit - r.oppProfit;
      wins += d > 0 ? 1 : d === 0 ? 0.5 : 0;
      diff += d; profit += r.myProfit; oppProfit += r.oppProfit;
      ordersWon += r.myWins;
    }
    const n = orderSets.length;
    per[name] = {
      winRate: wins / n, avgDiff: diff / n, avgProfit: profit / n,
      avgOppProfit: oppProfit / n, avgOrdersWon: ordersWon / n,
    };
    winSum += wins / n; diffSum += diff / n; profitSum += profit / n; nOpp++;
  }
  return {
    per,
    meanWinRate: winSum / nOpp,
    meanDiff: diffSum / nOpp,
    meanProfit: profitSum / nOpp,
    // Objective: duel win rate first, profit difference second.
    score: winSum / nOpp + diffSum / nOpp / 200,
  };
}

// --- CLI ---------------------------------------------------------------------
const mode = process.argv[2] ?? "eval";
const seeds = Number(process.argv[3] ?? 2000);
const orderSets = Array.from({ length: seeds }, (_, i) => genOrders(i + 1));

if (mode === "search") {
  const r = rng(12345);
  const candidates = [];
  const base = {
    a0: 0.24, a1: 0.1, aMin: 0.06, aMax: 0.62, lambdaMax: 4.2,
    lambdaK: 2.4, lambdaMid: 0.85, oppBoost: 0.3, lastAlphaScale: 0.55,
    endClear: 0, adapt: 0, adaptWindow: 8, adaptQuantile: 0.3,
    adaptMargin: 1, adaptTrust: 6, adaptRaise: 0, contestFactor: 0.5, adaptLower: 1,
  };
  candidates.push({ ...base });
  candidates.push({ ...base, adapt: 1 });
  for (let i = 0; i < 400; i++) {
    candidates.push({
      a0: 0.05 + r() * 0.35,
      a1: r() * 0.35,
      aMin: 0.02 + r() * 0.1,
      aMax: 0.45 + r() * 0.45,
      lambdaMax: 1 + r() * 7,
      lambdaK: 0.8 + r() * 4,
      lambdaMid: 0.3 + r() * 1.2,
      oppBoost: r() * 0.6,
      lastAlphaScale: 0.3 + r() * 0.7,
      endClear: Math.floor(r() * 6),
      adapt: r() < 0.6 ? 1 : 0,
      adaptWindow: 4 + Math.floor(r() * 12),
      adaptQuantile: r() * 0.6,
      adaptMargin: 0.5 + r() * 2,
      adaptTrust: 3 + Math.floor(r() * 8),
      adaptRaise: r(),
      contestFactor: 0.1 + r() * 0.9,
      adaptLower: r() < 0.5 ? 1 : 0,
    });
  }
  const scored = candidates.map((P) => {
    const full = evaluate(makeStrategy(P), orderSets, "all");
    const blind = evaluate(makeStrategy(P), orderSets, "blind");
    return {
      P,
      meanWinRate: (full.meanWinRate + blind.meanWinRate) / 2,
      meanDiff: (full.meanDiff + blind.meanDiff) / 2,
      meanProfit: (full.meanProfit + blind.meanProfit) / 2,
      score: (full.score + blind.score) / 2,
    };
  });
  scored.sort((a, b) => b.score - a.score);
  for (const s of scored.slice(0, 8)) {
    console.log(
      `score=${s.score.toFixed(4)} win=${(s.meanWinRate * 100).toFixed(1)}% ` +
      `diff=${s.meanDiff.toFixed(2)} profit=${s.meanProfit.toFixed(2)} ` +
      JSON.stringify(s.P),
    );
  }
  // Robustness of the winner under weaker information.
  const best = scored[0];
  for (const reveal of ["all", "winner", "history", "blind"]) {
    const e = evaluate(makeStrategy(best.P), orderSets, reveal);
    console.log(`best reveal=${reveal} win=${(e.meanWinRate * 100).toFixed(1)}% diff=${e.meanDiff.toFixed(2)}`);
  }
} else {
  const { bid } = await import("../main.ts");
  const strategy = (c) => bid({
    size: c.size, ceiling: c.ceiling, capacityLeft: c.cap,
    ordersLeft: c.ordersLeft, opponentCapacityLeft: c.oppCap,
    history: c.history,
  });
  for (const reveal of ["all", "winner", "history", "blind"]) {
    const e = evaluate(strategy, orderSets, reveal);
    console.log(`\n=== main.ts, reveal=${reveal}, seeds=${seeds} (x2 seats) ===`);
    for (const [name, s] of Object.entries(e.per)) {
      console.log(
        `${name.padEnd(28)} win=${(s.winRate * 100).toFixed(1)}% ` +
        `avgDiff=${s.avgDiff.toFixed(2)} myProfit=${s.avgProfit.toFixed(2)} ` +
        `oppProfit=${s.avgOppProfit.toFixed(2)} ordersWon=${s.avgOrdersWon.toFixed(1)}/60`,
      );
    }
    console.log(
      `MEAN win=${(e.meanWinRate * 100).toFixed(1)}% avgDiff=${e.meanDiff.toFixed(2)} avgProfit=${e.meanProfit.toFixed(2)}`,
    );
  }
}
