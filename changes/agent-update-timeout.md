---
type: fixed
---
`timon agent update` now exits with a clear error if the daemon or a piped prompt stalls, with a 60-second limit you can adjust using `--timeout`.
