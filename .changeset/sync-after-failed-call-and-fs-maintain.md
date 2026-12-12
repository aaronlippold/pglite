---
'@electric-sql/pglite': patch
---

Two follow-ups to syncing once per query through `PGliteWorker`. A top level `query()` or `exec()` that fails now syncs the filesystem like one that succeeds, as it can have committed work before the error (`exec('BEGIN; ...; COMMIT; <a statement that fails>')`); the worker used to persist it by syncing after every protocol message. And a filesystem can implement an optional `maintain()`, called after each protocol message that does not sync: the OPFS AHP filesystem uses it to refill its pool of file handles, which was only refilled by a sync, so a transaction that creates many files (a schema migration) no longer exhausts the pool.
