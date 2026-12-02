---
type: fixed
---
A Kanban task whose provider stays unreachable, or answers 529 Overloaded, now moves to its fallback backend instead of being retried on the same backend forever.
