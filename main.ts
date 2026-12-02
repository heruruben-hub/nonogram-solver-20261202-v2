// Nonogram solver: exact line solving (forward/backward DP over block
// placements), probing (try each unknown cell both ways, keep what both
// trials agree on / rule out the contradicting value), then depth-first
// search branching on the most constrained line. Work is budgeted in
// line-solve units scaled by puzzle size, never by the clock, so two runs
// on the same set produce byte-identical output. Every puzzle always gets
// a correctly formatted answer, solved or not (unknown cells become '.').
//
// Input:  /input/i001..i010/puzzle.txt  ("W H", H row clues, W column clues)
// Output: /output/<id>/solution.txt     (H lines of W '#' / '.' cells)
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Thrown when a phase's line-solve budget runs out; caught per phase so the
// progress made so far is kept and the next phase can try a different tack.
const BUDGET = { budgetExhausted: true };

// ---- line solver -------------------------------------------------------
// A clue [l0, l1, ...] becomes a small automaton. State (b, r) means we are
// inside block b having filled r of its cells (r = 0: block not started,
// r = lb: block complete, next cell must be empty or the line ends). One
// extra final state means every block is placed. Forward DP marks states
// reachable after each cell, backward DP marks states that can still reach
// an accepting state; a cell is forced when every surviving path agrees.
function buildMachine(clue) {
  const k = clue.length;
  const offset = [];
  let states = 0;
  for (let b = 0; b < k; b++) {
    offset.push(states);
    states += clue[b] + 1;
  }
  const finalState = states;
  states += 1;
  const emptyNext = new Int16Array(states).fill(-1);
  const fillNext = new Int16Array(states).fill(-1);
  const accept = new Uint8Array(states);
  for (let b = 0; b < k; b++) {
    const base = offset[b];
    const len = clue[b];
    emptyNext[base] = base; // gap before block b
    for (let r = 0; r < len; r++) fillNext[base + r] = base + r + 1;
    emptyNext[base + len] = b + 1 < k ? offset[b + 1] : finalState;
  }
  emptyNext[finalState] = finalState;
  accept[finalState] = 1;
  if (k > 0) accept[offset[k - 1] + clue[k - 1]] = 1; // last block ends at edge
  return { states, emptyNext, fillNext, accept };
}

// Shared DP scratch. Both buffers are zeroed over the used region at the
// start of every call: stale marks in cells the DP does not rewrite would
// otherwise be read as reachable states and corrupt deductions.
let fwdBuf = new Uint8Array(0);
let bwdBuf = new Uint8Array(0);
function ensureScratch(needed) {
  if (fwdBuf.length < needed) {
    fwdBuf = new Uint8Array(needed);
    bwdBuf = new Uint8Array(needed);
  }
}

// Solve one line of the grid in place. Cells are grid[base + i*step].
// Returns -1 on contradiction, otherwise the number of cells newly forced,
// whose positions are written into `changed`.
function solveLine(grid, base, step, n, machine, budget, changed) {
  budget.left -= 1;
  if (budget.left < 0) throw BUDGET;
  const S = machine.states;
  const emptyNext = machine.emptyNext;
  const fillNext = machine.fillNext;
  const accept = machine.accept;
  ensureScratch((n + 1) * S);
  const fwd = fwdBuf;
  const bwd = bwdBuf;
  fwd.fill(0, 0, (n + 1) * S);
  bwd.fill(0, 0, (n + 1) * S);

  fwd[0] = 1; // start state (block 0, run 0), or the final state if no blocks
  for (let i = 0; i < n; i++) {
    const v = grid[base + i * step];
    const allowEmpty = v !== FILLED;
    const allowFill = v !== EMPTY;
    const cur = i * S;
    const nxt = (i + 1) * S;
    for (let s = 0; s < S; s++) {
      if (!fwd[cur + s]) continue;
      if (allowEmpty) {
        const t = emptyNext[s];
        if (t >= 0) fwd[nxt + t] = 1;
      }
      if (allowFill) {
        const t = fillNext[s];
        if (t >= 0) fwd[nxt + t] = 1;
      }
    }
  }
  let reachable = false;
  const lastRow = n * S;
  for (let s = 0; s < S; s++) {
    if (accept[s]) {
      bwd[lastRow + s] = 1;
      if (fwd[lastRow + s]) reachable = true;
    }
  }
  if (!reachable) return -1;

  for (let i = n - 1; i >= 0; i--) {
    const v = grid[base + i * step];
    const allowEmpty = v !== FILLED;
    const allowFill = v !== EMPTY;
    const cur = i * S;
    const nxt = (i + 1) * S;
    for (let s = 0; s < S; s++) {
      let ok = 0;
      if (allowEmpty) {
        const t = emptyNext[s];
        if (t >= 0 && bwd[nxt + t]) ok = 1;
      }
      if (!ok && allowFill) {
        const t = fillNext[s];
        if (t >= 0 && bwd[nxt + t]) ok = 1;
      }
      bwd[cur + s] = ok;
    }
  }

  let count = 0;
  for (let i = 0; i < n; i++) {
    const idx = base + i * step;
    if (grid[idx] !== UNKNOWN) continue;
    const cur = i * S;
    const nxt = (i + 1) * S;
    let canEmpty = false;
    let canFill = false;
    for (let s = 0; s < S; s++) {
      if (!fwd[cur + s]) continue;
      if (!canEmpty) {
        const t = emptyNext[s];
        if (t >= 0 && bwd[nxt + t]) canEmpty = true;
      }
      if (!canFill) {
        const t = fillNext[s];
        if (t >= 0 && bwd[nxt + t]) canFill = true;
      }
      if (canEmpty && canFill) break;
    }
    if (canFill && !canEmpty) {
      grid[idx] = FILLED;
      changed[count++] = i;
    } else if (canEmpty && !canFill) {
      grid[idx] = EMPTY;
      changed[count++] = i;
    } else if (!canEmpty && !canFill) {
      return -1; // cannot happen when an accepting path exists
    }
  }
  return count;
}

// ---- puzzle context ----------------------------------------------------
// One context per puzzle: clue machines plus reusable propagation scratch.
// Propagation is never re-entrant, so sharing the queue is safe.
function makeContext(width, height, rowClues, colClues) {
  return {
    width,
    height,
    rowClues,
    colClues,
    rowMachines: rowClues.map(buildMachine),
    colMachines: colClues.map(buildMachine),
    queue: new Int32Array(width + height + 1),
    inQueue: new Uint8Array(width + height),
    changed: new Int32Array(Math.max(width, height)),
  };
}

// Propagate line deductions to a fixed point. dirtyRows/dirtyCols list the
// lines to start from (null = every line). The grid must already be at a
// fixed point apart from those lines. Returns false on contradiction.
function propagate(ctx, grid, budget, dirtyRows, dirtyCols) {
  const W = ctx.width;
  const H = ctx.height;
  const queue = ctx.queue;
  const inQueue = ctx.inQueue;
  inQueue.fill(0);
  let head = 0;
  let tail = 0;
  const enqueue = (code) => {
    if (!inQueue[code]) {
      inQueue[code] = 1;
      queue[tail++] = code;
      if (tail === queue.length) {
        // Compact: drop the processed prefix (codes are rows 0..H-1,
        // then columns H..H+W-1, each queued at most once at a time).
        queue.copyWithin(0, head, tail);
        tail -= head;
        head = 0;
      }
    }
  };
  if (dirtyRows === null) {
    for (let r = 0; r < H; r++) enqueue(r);
    for (let c = 0; c < W; c++) enqueue(H + c);
  } else {
    for (const r of dirtyRows) enqueue(r);
    for (const c of dirtyCols) enqueue(H + c);
  }
  while (head < tail) {
    const code = queue[head++];
    inQueue[code] = 0;
    if (code < H) {
      const n = solveLine(grid, code * W, 1, W, ctx.rowMachines[code], budget, ctx.changed);
      if (n < 0) return false;
      for (let i = 0; i < n; i++) enqueue(H + ctx.changed[i]);
    } else {
      const c = code - H;
      const n = solveLine(grid, c, W, H, ctx.colMachines[c], budget, ctx.changed);
      if (n < 0) return false;
      for (let i = 0; i < n; i++) enqueue(ctx.changed[i]);
    }
  }
  return true;
}

function countUnknown(grid) {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
  return n;
}

// Check a fully filled grid against every clue (runs of '#' per line).
function isSolution(ctx, grid) {
  const W = ctx.width;
  const H = ctx.height;
  for (let r = 0; r < H; r++) {
    if (!lineMatches(grid, r * W, 1, W, ctx.rowClues[r])) return false;
  }
  for (let c = 0; c < W; c++) {
    if (!lineMatches(grid, c, W, H, ctx.colClues[c])) return false;
  }
  return true;
}
function lineMatches(grid, base, step, n, clue) {
  let b = 0;
  let run = 0;
  for (let i = 0; i < n; i++) {
    if (grid[base + i * step] === FILLED) {
      run++;
    } else if (run > 0) {
      if (b >= clue.length || clue[b] !== run) return false;
      b++;
      run = 0;
    }
  }
  if (run > 0) {
    if (b >= clue.length || clue[b] !== run) return false;
    b++;
  }
  return b === clue.length;
}

// ---- probing -----------------------------------------------------------
// For each unknown cell, propagate a trial with the cell filled and one
// with it empty. A contradicting trial fixes the cell to the other value;
// cells both trials agree on are fixed too. Repeat whole passes until one
// pass changes nothing. The grid is mutated in place (and stays propagated),
// so a budget abort keeps every deduction made so far. Returns false if the
// grid itself is contradictory.
function probing(ctx, grid, budget) {
  const W = ctx.width;
  while (true) {
    const unknowns = [];
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] === UNKNOWN) unknowns.push(i);
    }
    if (unknowns.length === 0) return true;
    let progressed = false;
    for (const idx of unknowns) {
      if (grid[idx] !== UNKNOWN) continue;
      const r = Math.floor(idx / W);
      const c = idx % W;

      const trialFilled = grid.slice();
      trialFilled[idx] = FILLED;
      const filledOk = propagate(ctx, trialFilled, budget, [r], [c]);
      if (filledOk && countUnknown(trialFilled) === 0 && isSolution(ctx, trialFilled)) {
        grid.set(trialFilled);
        return true;
      }
      const trialEmpty = grid.slice();
      trialEmpty[idx] = EMPTY;
      const emptyOk = propagate(ctx, trialEmpty, budget, [r], [c]);
      if (emptyOk && countUnknown(trialEmpty) === 0 && isSolution(ctx, trialEmpty)) {
        grid.set(trialEmpty);
        return true;
      }

      if (!filledOk && !emptyOk) return false;
      if (!filledOk || !emptyOk) {
        grid[idx] = filledOk ? FILLED : EMPTY;
        progressed = true;
        if (!propagate(ctx, grid, budget, [r], [c])) return false;
        continue;
      }
      // Intersection of the two trials: sound, since every solution takes
      // one branch or the other.
      const dirtyRows = [];
      const dirtyCols = [];
      const rowSeen = new Uint8Array(ctx.height);
      const colSeen = new Uint8Array(ctx.width);
      for (let i = 0; i < grid.length; i++) {
        if (grid[i] === UNKNOWN && trialFilled[i] !== UNKNOWN && trialFilled[i] === trialEmpty[i]) {
          grid[i] = trialFilled[i];
          progressed = true;
          const rr = Math.floor(i / W);
          const cc = i % W;
          if (!rowSeen[rr]) { rowSeen[rr] = 1; dirtyRows.push(rr); }
          if (!colSeen[cc]) { colSeen[cc] = 1; dirtyCols.push(cc); }
        }
      }
      if (dirtyRows.length > 0 || dirtyCols.length > 0) {
        if (!propagate(ctx, grid, budget, dirtyRows, dirtyCols)) return false;
      }
      if (countUnknown(grid) === 0) return true;
    }
    if (!progressed) return true;
  }
}

// ---- depth-first search ------------------------------------------------
// Branch on the first unknown cell of the row/column with the fewest
// unknowns, trying FILLED first. With useProbing, each node is probed to a
// fixed point before branching. Returns a solved grid, or null when the
// search space under this grid is exhausted. Budget exhaustion (or a depth
// cap that keeps the call stack safe on huge puzzles) throws BUDGET.
function dfs(ctx, grid, budget, useProbing, depth) {
  if (depth > 700) throw BUDGET;
  if (useProbing) {
    if (!probing(ctx, grid, budget)) return null;
  }
  const W = ctx.width;
  const H = ctx.height;
  const rowUnknown = new Int32Array(H);
  const colUnknown = new Int32Array(W);
  let total = 0;
  for (let r = 0; r < H; r++) {
    const base = r * W;
    for (let c = 0; c < W; c++) {
      if (grid[base + c] === UNKNOWN) {
        rowUnknown[r]++;
        colUnknown[c]++;
        total++;
      }
    }
  }
  if (total === 0) return isSolution(ctx, grid) ? grid : null;

  let bestCount = Infinity;
  let branchIdx = -1;
  for (let r = 0; r < H; r++) {
    if (rowUnknown[r] > 0 && rowUnknown[r] < bestCount) {
      bestCount = rowUnknown[r];
      for (let c = 0; c < W; c++) {
        if (grid[r * W + c] === UNKNOWN) { branchIdx = r * W + c; break; }
      }
    }
  }
  for (let c = 0; c < W; c++) {
    if (colUnknown[c] > 0 && colUnknown[c] < bestCount) {
      bestCount = colUnknown[c];
      for (let r = 0; r < H; r++) {
        if (grid[r * W + c] === UNKNOWN) { branchIdx = r * W + c; break; }
      }
    }
  }
  const br = Math.floor(branchIdx / W);
  const bc = branchIdx % W;
  for (const value of [FILLED, EMPTY]) {
    const child = grid.slice();
    child[branchIdx] = value;
    if (!propagate(ctx, child, budget, [br], [bc])) continue;
    const solved = dfs(ctx, child, budget, useProbing, depth + 1);
    if (solved !== null) return solved;
  }
  return null;
}

// ---- per-puzzle driver -------------------------------------------------
// Budgets are in line-solve units, scaled by size. Large puzzles (60-70 a
// side) rarely yield to local propagation, so they get a bounded attempt
// only; small/medium ones get probing, then plain DFS, then DFS with
// probing at every node.
function solvePuzzle(ctx) {
  const cells = ctx.width * ctx.height;
  const large = cells > 2600;
  const grid = new Int8Array(cells);
  if (!propagate(ctx, grid, { left: 1000000 }, null, null)) return grid;
  if (countUnknown(grid) === 0) return grid;

  // Phase A: probing.
  try {
    const budget = { left: large ? 3000 + 2 * cells : 40000 + 40 * cells };
    if (!probing(ctx, grid, budget)) return grid;
  } catch (e) {
    if (e !== BUDGET) throw e;
  }
  if (countUnknown(grid) === 0) return grid;

  // Phase B: DFS from the probed grid.
  try {
    const budget = { left: large ? 5000 + 3 * cells : 30000 + 40 * cells };
    const solved = dfs(ctx, grid.slice(), budget, false, 0);
    if (solved !== null) return solved;
    if (!large) return grid; // search exhausted: no solution under this grid
  } catch (e) {
    if (e !== BUDGET) throw e;
  }
  if (large) return grid;

  // Phase C: DFS with probing at every node (small/medium only).
  try {
    const budget = { left: 40000 + 80 * cells };
    const solved = dfs(ctx, grid.slice(), budget, true, 0);
    if (solved !== null) return solved;
  } catch (e) {
    if (e !== BUDGET) throw e;
  }
  return grid;
}

// ---- I/O ---------------------------------------------------------------
function parseClue(line) {
  if (line === undefined) return [];
  const parts = line.trim().split(/\s+/).filter((p) => p.length > 0);
  const clue = [];
  for (const p of parts) {
    const v = Number(p);
    if (Number.isFinite(v) && v > 0) clue.push(Math.floor(v));
  }
  return clue;
}

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(inputDir).sort()) {
  const lines = readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8').split('\n');
  const dims = lines[0].trim().split(/\s+/).map(Number);
  const width = dims[0];
  const height = dims[1];
  const rowClues = [];
  for (let r = 0; r < height; r++) rowClues.push(parseClue(lines[1 + r]));
  const colClues = [];
  for (let c = 0; c < width; c++) colClues.push(parseClue(lines[1 + height + c]));

  let grid = new Int8Array(width * height);
  try {
    grid = solvePuzzle(makeContext(width, height, rowClues, colClues));
  } catch (e) {
    // Never leave an instance unanswered: fall through with an empty grid,
    // which is at least in the stated format.
    grid = new Int8Array(width * height);
  }
  const rows = [];
  for (let r = 0; r < height; r++) {
    let row = '';
    for (let c = 0; c < width; c++) {
      row += grid[r * width + c] === FILLED ? '#' : '.';
    }
    rows.push(row);
  }
  mkdirSync(join(outputDir, id), { recursive: true });
  writeFileSync(join(outputDir, id, 'solution.txt'), rows.join('\n') + '\n');
}
