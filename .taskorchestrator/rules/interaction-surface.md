# interaction-surface

How a seat that plans or changes state accounts for everything else that touches it.

1. **Map the surface first.** Before planning or changing a piece of state, a flag or a mode, list
   every existing code path that reads or writes it: effects, callbacks, reset and cleanup paths,
   callers with other parameter combinations, and both the backend commands and the frontend
   consumers of the data it controls. Search; do not rely on the call path in front of you.
2. **Record it.** A planner writes the list as the note's `Surface:` line. An implementer handles
   every path on that line, or names the ones left, with why, under `Not done:`.
3. **A flag works only where it is checked.** A new flag or mode is not done until every consumer
   of the data it controls checks it.
