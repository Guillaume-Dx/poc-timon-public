---
type: fixed
---
A pull request whose checks the GitHub account cannot read (a fine-grained token), or read with a `gh` older than 2.72.0, now shows everything else instead of failing whole, says when its checks are not readable, and `timon doctor` warns about a `gh` that is too old.
