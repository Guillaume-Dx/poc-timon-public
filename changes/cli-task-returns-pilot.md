---
type: fixed
---
The return of a task created from the terminal no longer wakes a coder or a reviewer of the project: it goes to the project's orchestrator, or to the main one when the project has none, and `timon agent create` and `timon agent update` take `--role` so an agent made there is not an orchestrator by default.
