// lib/bracketEngine.js
// Browser version of the plumber.R bracket API (query_bracket / query_bracket_s16).
// Reads the static files written by export_bracket_static.R from /public/bracket2026/.

const BASE = "/bracket2026";
const cache = {};          // mode -> Promise<{ meta, exit }>

// exit round needed for each outcome (same as the R switch())
const EXIT_NUM = {
  full: { loss_r1: 1, loss_r2: 2, loss_r3: 3, loss_r4: 4, loss_r5: 5, loss_r6: 6, champion: 7,
          win_r1: 2, win_r2: 3, win_r3: 4, win_r4: 5, win_r5: 6 },
  s16:  { loss_r3: 3, loss_r4: 4, loss_r5: 5, loss_r6: 6, champion: 7,
          win_r3: 4, win_r4: 5, win_r5: 6 },
};

// which collision-map rounds matter after a loss / win at each round (same as the R switch())
const RELEVANT = {
  full: {
    loss: { 1: ["r32", "sweet16", "elite8", "final4", "championship"], 2: ["sweet16", "elite8", "final4", "championship"],
            3: ["elite8", "final4", "championship"], 4: ["elite8", "final4", "championship"],
            5: ["final4", "championship"], 6: ["championship"] },
    win:  { 2: ["r32", "sweet16", "elite8", "final4", "championship"], 3: ["sweet16", "elite8", "final4", "championship"],
            4: ["elite8", "final4", "championship"], 5: ["final4", "championship"], 6: ["championship"] },
  },
  s16: {
    loss: { 3: ["elite8", "final4", "championship"], 4: ["elite8", "final4", "championship"],
            5: ["final4", "championship"], 6: ["championship"] },
    win:  { 4: ["elite8", "final4", "championship"], 5: ["final4", "championship"], 6: ["championship"] },
  },
};

// minimum exit round to count toward each column ("winner" = exactly 7)
const COL_MIN = { round32: 2, sweet16: 3, elite8: 4, final4: 5, championship: 6, winner: 7 };

const prefix = (mode) => (mode === "s16" ? "s16" : "full");
const toArr = (x) => (x == null ? [] : Array.isArray(x) ? x : typeof x === "object" ? [] : [x]);
const round4 = (x) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : x);

async function gunzipIfNeeded(buf) {
  const bytes = new Uint8Array(buf);
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;          // already decompressed by the server
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function loadBaseline(mode) {
  const r = await fetch(`${BASE}/${prefix(mode)}_baseline.json`);
  if (!r.ok) throw new Error(`baseline ${r.status}`);
  return r.json();
}

function loadSims(mode) {
  const p = prefix(mode);
  if (!cache[p]) {
    cache[p] = Promise.all([
      fetch(`${BASE}/${p}_meta.json`).then((r) => { if (!r.ok) throw new Error(`meta ${r.status}`); return r.json(); }),
      fetch(`${BASE}/${p}_exit.bin.gz`).then((r) => { if (!r.ok) throw new Error(`sims ${r.status}`); return r.arrayBuffer(); }).then(gunzipIfNeeded),
    ]).then(([meta, exit]) => {
      const nTeams = meta.n_teams[0] ?? meta.n_teams, nSims = meta.n_sims[0] ?? meta.n_sims;
      if (exit.length !== nTeams * nSims) throw new Error("simulation file size mismatch");
      return { meta: { ...meta, n_teams: nTeams, n_sims: nSims }, exit };
    });
    cache[p].catch(() => delete cache[p]);              // allow a retry after a failed download
  }
  return cache[p];
}

/**
 * Same result as GET /query (mode "full") or /s16/query (mode "s16").
 * conditions: { "Duke": "win_r3", "Houston": "loss_r4", ... }
 * Returns an array of rows, or { error } like the R API.
 */
export async function queryBracket(mode, conditions, { sortBy = "delta_winner", regionOnly = null } = {}) {
  const m = prefix(mode);
  const { meta, exit } = await loadSims(m);
  const { n_teams: T, n_sims: N, teams, seeds, rate_cols: cols } = meta;
  const idx = Object.fromEntries(teams.map((t, i) => [t, i]));

  // 1) keep the simulations that match every condition
  const conds = [];
  const conditioned = {};
  for (const [team, val] of Object.entries(conditions)) {
    const i = idx[team];
    const num = EXIT_NUM[m][val];
    if (i === undefined || num === undefined) continue;
    const loss = val.startsWith("loss_");
    conds.push({ i, num, loss });
    conditioned[team] = { round: num, type: loss ? "loss" : "win" };
  }
  const keep = new Uint8Array(N);
  let nKept = 0;
  for (let s = 0, off = 0; s < N; s++, off += T) {
    let ok = 1;
    for (let c = 0; c < conds.length; c++) {
      const e = exit[off + conds[c].i];
      if (e === 0 || (conds[c].loss ? e !== conds[c].num : e < conds[c].num)) { ok = 0; break; }
    }
    keep[s] = ok;
    nKept += ok;
  }
  if (nKept < 100) return { error: `Only ${nKept} sims match — try loosening conditions` };

  // 2) how often each team reaches each round in the kept simulations (NA exits ignored, like na.rm = TRUE)
  const valid = new Float64Array(T);
  const reach = cols.map(() => new Float64Array(T));
  for (let s = 0, off = 0; s < N; s++, off += T) {
    if (!keep[s]) continue;
    for (let t = 0; t < T; t++) {
      const e = exit[off + t];
      if (e === 0) continue;
      valid[t]++;
      for (let c = 0; c < cols.length; c++) {
        const col = cols[c];
        if (col === "winner" ? e === 7 : e >= COL_MIN[col]) reach[c][t]++;
      }
    }
  }

  let rows = teams.map((team, t) => {
    const row = { teams: team, seed: seeds[t], n_sims: nKept };
    cols.forEach((col, c) => {
      const rate = m === "s16" && col === "sweet16" ? 1 : reach[c][t] / valid[t];
      const base = meta.base_counts[col][t] / N;
      row[col] = rate;
      row[`delta_${col}`] = m === "s16" && col === "sweet16" ? 0 : rate - base;
    });
    return row;
  });

  // 3) only teams whose path crosses the conditioned teams (collision map), minus the conditioned teams
  const relevant = new Set();
  for (const [team, info] of Object.entries(conditioned)) {
    const rounds = RELEVANT[m][info.type][info.round] || [];
    const coll = meta.collision[team] || {};
    rounds.forEach((r) => toArr(coll[r]).forEach((x) => relevant.add(x)));
  }
  if (relevant.size > 0) rows = rows.filter((r) => relevant.has(r.teams));
  rows = rows.filter((r) => !(r.teams in conditions));
  if (regionOnly) rows = rows.filter((r) => String(r.seed).slice(0, 1) === regionOnly);

  // 4) sort (largest first, ties keep bracket order) and round like the API
  const key = (r) => (Number.isFinite(r[sortBy]) ? r[sortBy] : -Infinity);    // R puts NA/NaN last
  rows.sort((a, b) => key(b) - key(a));
  rows = rows.slice(0, m === "s16" ? 16 : 64);
  for (const r of rows) for (const col of cols) { r[col] = round4(r[col]); r[`delta_${col}`] = round4(r[`delta_${col}`]); }
  return rows;
}
