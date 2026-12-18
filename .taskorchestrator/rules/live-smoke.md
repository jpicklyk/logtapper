# live-smoke

How the seat that owns a `live-smoke` note smokes the change before merge.

1. **The built app, not the dev server.** Build a production build and drive it over the Chrome
   DevTools Protocol. A dev-server run does not count.
2. **Walk what was claimed.** Exercise the user-visible path each acceptance criterion claims, or,
   for a bug, the reproduction from the diagnosis, which must now behave as expected.
3. **Record, briefly.** What was exercised, what passed, and anything seen that is out of scope.
4. **A skip is written, never silent.** A change with no user-visible path (backend-only, MCP-only)
   names the tool call or command that checked it instead. Any other skip states why; the note is
   still required.
