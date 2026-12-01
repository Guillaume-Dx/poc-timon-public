---
type: added
---
An agent that runs on one machine, a server for instance, can now control the screen of another, such as your Mac: pair the agent's daemon into the host's machines, turn on sharing there and choose which agents and applications it allows, then point the agent at that computer. Both sides must agree and the stricter mode wins, the host opens the connection (the agent's daemon never reaches in), stopping and resuming stay with a person on the host, and every command is journaled on both sides; see "Control another computer" in the documentation.
