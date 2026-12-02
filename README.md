# Nonogram Solver

Entry for the make.fun bounty "Build the best nonogram solver, 2 December 2026"
(`nonogram-solver-01-run-20261202`). Plain JavaScript in `main.ts`, Node 22,
only `node:fs` and `node:path`. It reads `/input/i001`..`i010/puzzle.txt` and
writes `/output/<id>/solution.txt` (`#` filled, `.` empty), always in the
stated format even when a puzzle is not fully solved.

## Approach

1. **Exact line solving.** Each row/column clue becomes a small automaton
   (state = current block + run length so far). A forward DP marks states
   reachable after each cell and a backward DP marks states that can still
   complete the line; a cell is forced only when every surviving placement
   agrees on it. Deductions propagate through a worklist of dirty rows and
   columns until a fixed point. The shared DP scratch buffers are zeroed at
   the start of every line solve so stale marks cannot leak between calls.

2. **Probing.** Every unknown cell is tried both ways (filled and empty),
   each trial propagated to a fixed point. If one trial contradicts, the
   cell takes the other value; cells both trials agree on are fixed as
   well. Passes repeat until a full pass changes nothing.

3. **Depth-first search.** Branch on the first unknown cell of the row or
   column with the fewest unknowns, trying filled first, propagating after
   each guess. A second search variant probes at every node.

## Budgeting

The 60-second wall is shared by all 10 puzzles and the two graded executions
must match byte for byte, so work is budgeted by count, never by the clock:
each phase gets an allowance of line solves scaled by puzzle size
(cells = width × height; large = more than 2600 cells).

- Phase A (probing): small/medium `40000 + 40·cells`, large `3000 + 2·cells`
- Phase B (DFS): small/medium `30000 + 40·cells`, large `5000 + 3·cells`
- Phase C (DFS + probing per node, small/medium only): `40000 + 80·cells`

Large 60–70 puzzles seldom yield to local propagation, so they get a bounded
attempt rather than eating the whole wall. Whatever the outcome, every
puzzle produces a correctly formatted answer (unknown cells written as `.`).
