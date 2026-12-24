---
name: orca-cofre
description: Run a command that needs a secret (API token, password) without seeing it. Use when a command needs a credential you do not have, instead of asking the person to paste it in the chat.
---

# Ask for a secret

```bash
orca-cofre request NPM_TOKEN --why "publish 1.4.0" -- npm publish
```

The person sees the reason and the exact command in Orca, types the value there and releases it. The
command runs with the secret in the environment variable you named. You get its output, with the value
masked, and its exit code.

- Name it like an environment variable: capitals, digits and `_`.
- Ask for the smallest command that needs the secret, not a shell or a long script.
- To use the variable inside the command, let the command expand it, in single quotes:
  `orca-cofre request TOKEN --why "list my repos" -- sh -c 'printf "Authorization: Bearer %s" "$TOKEN" | curl -fsS -H @- https://api.example.com'`
- Other users of the machine can see a program's arguments. Give it the value by the environment or standard
  input, as above, never as an argument.
- Do not use commands that save the credential. `docker login`, for one, writes it to `~/.docker/config.json`
  unless a credential helper is set up.
- Only `PATH` and the folder come from your shell. Pass any other variable in the command:
  `-- env AWS_PROFILE=dev aws s3 ls`. There is no standard input.
- It waits up to 5 minutes (`--timeout SECONDS`). Allow your own tool call at least that long.
- Every use needs a new release, so do all that needs the secret in one command.
- Never print, encode, write to a file or send the value anywhere else, and never ask for it in the chat.

If the last line on stderr says `released; the command exited with N`, the command ran and N is its own
code, whatever the table says.

| Exit code | Meaning |
|---|---|
| the command's own | It ran |
| 2 | Wrong use, or the command is too long; nobody was asked |
| 123 | The value was released, but the command was stopped or could not start. **Part of the work may be done: check before you try again** |
| 124 | Nobody answered in time |
| 125 | Orca or the terminal failed |
| 126 | The person declined; nothing ran. Do not ask again without a new reason |
| 127 | The command was not found; nobody was asked |
