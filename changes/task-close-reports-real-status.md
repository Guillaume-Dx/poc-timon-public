---
type: fixed
---
`timon task mark-as-done` and `timon task done` no longer print "→ DONE" when a merge guard keeps the task blocked: they show the real status and its reason, and exit with an error.
