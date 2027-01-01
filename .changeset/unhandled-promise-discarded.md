---
'@rivet/engine-bugs': patch
---

`unhandled-promise` now flags a promise only when its result is thrown away.
Promises that are returned, assigned, passed on, marked with `void`, or caught
further along the chain are no longer reported.
