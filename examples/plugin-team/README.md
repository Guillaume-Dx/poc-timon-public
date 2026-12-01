# Team pack

A pure team pack: no JavaScript, no `main`, no browser half, no permission.
The package ships one data file, `team.json`, a `timon-agent-import` v1
document that describes three agents (an editor, a writer and a proofreader)
working as one team.

## What it shows

- `timon.kind: "team"` with `apiVersion: 21`, and `timon.team.manifest`
  naming the document inside the package.
- An identity (`soul`) and working instructions (`instructions`) for each
  agent, and the role it proposes (`hints.role`).
- Two text-only skills, an MCP server reached over HTTP that names the secret
  it needs (`secretNames`) without its value, and a weekly routine.
- A group, which becomes the team the three agents belong to.
- The project roles the team holds (`roles`): the editor researches, the
  writer writes, the proofreader reviews.
- A pipeline of the three agents (`pipelines`), "Brief to article", run with
  a `brief` input.
- Two variables in the editor's identity, `{{team.name}}` and
  `{{project.name}}`, replaced once, when the team is installed.

## Try it

```bash
timon plugin check ./examples/plugin-team
timon plugin add ./examples/plugin-team
```

The pack is unsigned: it loads only in developer mode
(`developer.unsignedPlugins`). Turn it on in **Plugins**: the team assistant
asks where the team goes, shows each agent, then installs it. From a
terminal: `timon team install example-team --new-project writing`.

## Rules

- No working folder (`hints.cwd`) and no absolute path: the folder comes from
  the project the team is installed in.
- No secret value: name secrets in `secretNames`; the person enters them in
  the vault afterwards.
- No MCP server that runs a program (`stdio`): only `http`.
- Skills are text only: no companion files, no code.
- MCP servers and routines arrive switched off, whatever the document says;
  a backend or a model is a suggestion, never applied.
- Roles are set only on a project the team creates; the pipeline is created
  without a schedule and runs only when somebody runs it.

Replace the example address of the MCP server with a real one, or remove the
server, before you share your own pack. Sign it with `timon plugin sign`.
