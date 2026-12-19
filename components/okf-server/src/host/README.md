<<<<<<< HEAD
# src/host/ — RESERVED for the pending composition-root move (H1).

Nothing lives here yet: the host today is the legacy tree (package.json
`main: index.js`, `controllers/`, `middleware/`) until the composition-root
slice collapses the wiring into `src/host/main.js` (see the
src/domain/repository/service.js header for the slice it belongs to). Once
the move lands, `main.js` is the only module that may require src/adapters
(H1).
=======
# src/host/: composition root (main.js) and HTTP driving adapters.
# Only main.js may require src/adapters (H1).
>>>>>>> origin/main
