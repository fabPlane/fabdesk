# fab_router's path search in Blood (measurement only)

Nothing here is wired into the app. It asks how much faster the hot loop of `fabPlane/fab_router` (A* on a grid, with an
exact copper clearance test for every step) is in Blood, and how much of that plain TypeScript could get.

- `dump.ts` routes a board, then re-routes every connection with fab_router's own functions and writes the same queries to a file.
- `tight.ts` does the same steps on flat typed arrays. `native/` is that in Blood.
- All three must print the same `found`, `pops` and `hash` (every point of every path), or the timing means nothing.
- Left out of all three: board edge, keepouts, hole clearance and vias. So this is the hot loop, not a router.

```sh
bun dump.ts <fab_router> <fab_router>/spec/acceptance/boards/cm5-carrier.dsn /tmp/cm5.bin 30 7
bun tight.ts /tmp/cm5.bin 7
cd native && blood build --release fabsearch.main -o /tmp/fabsearch && /tmp/fabsearch < /tmp/cm5.bin
```

fab_router is GPL-3.0 or FabPlane commercial, and these ports follow its code, so the same licence applies to this folder.

## Measured, 2027-01-02

M2 Max, Blood 0.0.29, 7 repetitions in each of 3 fresh processes, interleaved. Results were identical in all three versions.

| Median (range), ms | cm5-carrier | DAC2020 bm07 |
|---|---:|---:|
| fab_router today | 535 (516–1080) | 43 (40–66) |
| Flat TypeScript | 332 (189–673) | 35 (33–39) |
| Blood | 120 (120–124) | 7.8 (7.8–8.1) |

Blood is 4.5–5.5× faster than today's code and 2.8–4.5× faster than the flat TypeScript. On cm5 the TypeScript version's first
repetition takes 189 ms and later ones are slower; the reason was not found.

A full route of cm5-carrier takes 21 s on that Mac. In one profiled run the search ported here (`aStar`) was 32% of it and the
search with vias (`aStarLayered`, not ported) 65%. If the same 4.5× held, porting `aStar` alone would give about 16 s and both
about 5 s. That is an estimate and a best case, because vias, board edges, keepouts and hole clearance are left out here.
