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
