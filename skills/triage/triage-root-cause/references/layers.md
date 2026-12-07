# Read-only checks per layer

Read in step 2. Order from poteto's `fix-root-causes` ("suspect state before code")
and the triage recipe's prompt.

| Layer | Look for | Read-only checks |
|---|---|---|
| State | Stale caches, lock files, sessions, in-memory singletons | `ls -la` cache and lock dirs; run the capsule from a fresh temp `HOME` (`HOME=$(mktemp -d) sh repro.sh`) |
| Environment | Runtime version, OS, TZ, locale, env vars | `node -v`, `python -V`; re-run the capsule with `TZ=UTC`, `LC_ALL=C`, an env var unset |
| Configuration | Config files, feature flags, defaults | `git log -n 5 -- config/`; diff the config the report shows against the default |
| Persistent data | Schema drift, malformed rows, migrations | Read the migration list; inspect the fixture row the capsule uses |
| Code | The traced path | `git log -n 10 -L<start>,<end>:<file>`; `git log -S'<symbol>'`; `git blame` on the raising line |

A layer is ruled out by an observation ("capsule still red with a fresh HOME"),
not by an argument.
