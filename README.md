# Cofre

An [Orca](https://github.com/stablyai/orca) plugin that lets an agent use a secret it never sees.

*[Português](README.pt-BR.md)*

The agent asks for a secret by naming the command that needs it. A panel in Orca shows you where the
request came from, why, and the exact command. You type the value and press **Release**. The command
runs with the secret in its environment, and the agent gets the output with the value masked.

```console
$ orca-cofre request NPM_TOKEN --why "publish 1.4.0" -- npm publish
orca-cofre: asked for NPM_TOKEN; waiting for the answer in Orca's Cofre panel
...
orca-cofre: NPM_TOKEN: released; the command exited with 0
```

It works for agents on your computer, in WSL and on every Orca server you paired. It uses the
connection Orca already has: no daemon, open port or extra token.

## Install

**1. The plugin**, on the computer where you use the Orca app (1.4.300 or newer):

```bash
orca plugin install filipemarruda/orca-cofre
```

**2. The command**, on each Linux or macOS machine (or WSL) where agents run. It needs Node 20 and no other package:

```bash
npm install -g github:filipemarruda/orca-cofre
```

**3. Tell your agents about it.** Copy [skills/orca-cofre](skills/orca-cofre/SKILL.md) to your agent's
skills folder, or paste its text into your `AGENTS.md`.

## Use

- A new request opens the panel and sends a notification.
- **Save for next time** keeps the value in Orca's encrypted plugin storage. The next request with that
  name still waits for your click. You can delete or replace a saved value, but not see it.
- Saving is offered only if your computer has a key store to protect it.
- A request expires after 5 minutes, or the time the agent chose.

### Background requests

With `--background` the agent does not wait. It gets a code and can end its turn; when you answer, or
the request expires, the result arrives in its conversation as a message.

```console
$ orca-cofre request NPM_TOKEN --why "publish 1.4.0" --background -- npm publish
k7m2x9qd
orca-cofre: asked for NPM_TOKEN; the answer will come to this conversation as a message
$ orca-cofre result k7m2x9qd
{"code":"k7m2x9qd","name":"NPM_TOKEN","state":"done","exit":0,...}
orca-cofre: done, exit 0: released; the command exited with 0
```

- It works only inside an Orca agent conversation (`ORCA_AGENT_SESSION_ID`).
- You have 24 hours to answer (`--timeout`). The command is stopped after 1 hour (`--run-timeout`).
- The panel counts from when it first saw the request, so less time may be left than it shows.
- The masked output stays on the agent's machine, in `~/.local/state/orca-cofre`. The next background
  request deletes results older than 7 days.
- If that machine or Orca restarts, or Orca is closed when the request ends, no message may arrive;
  `orca-cofre result CODE` still tells how it ended. It says `lost` if the machine restarted or the
  request's terminal was killed (`kill -9`, out of memory). After a kill, a command you had already
  released can keep running, past the limit too.

## What it protects

- The value stays out of the chat, the agent's context and the terminal history.
- It travels encrypted to a key made for that one request. The key is tied to the command you saw: if
  the command is changed, the value does not open.
- You see the exact file that runs (`/usr/bin/npm`, not just `npm`) and the `PATH` it runs with.
- The value is masked in the command's output, also in base64, hex, URL and JSON form.

## What it does not protect

- **The command gets the secret.** If you release it to a command that sends or stores it, it is out.
  Read the command. If it runs a script, the script can do anything. Programs that it starts by name
  come from its `PATH`: open **PATH it runs with** if a folder you do not trust could be in it.
- **It is not a sandbox.** Another process with the same user on that machine can read a running
  command's environment, or make a request that looks real. If the command puts the value in a
  program's arguments (`curl -H "... $TOKEN"`), other users of the machine can see it too.
- Masking covers common encodings. A command that transforms the value in another way can reveal it.
  A value under about 7 characters is not masked inside longer base64 text, such as a Basic auth header.

## Limits

- The Orca app must be open; a server without a window cannot show the panel.
- Agents in native Windows shells are not supported. Use WSL.
- A value is one line of up to 8 KB. Spaces around it are removed. For a key file, save its base64 and
  decode it in the command.
- The command, its folder and `PATH` together can have about 10 KB. Put a longer command in a script file.
- Used on Linux and WSL. On macOS the command passes the same tests, but nobody has used it with the app yet.
- The command gets the agent's `PATH` and folder, but not its other variables or its standard input. To
  pass a variable, put it in the command, where you can see it: `-- env AWS_PROFILE=dev aws s3 ls`.

## Develop

```bash
npm test                 # the command, in a real terminal (Linux or macOS; needs python3, and Chrome for `fill`)
orca plugin validate .   # the plugin
orca plugin test .
orca plugin check .
```

CI runs only `npm test`: the `orca plugin` commands need an installed Orca. Run `orca plugin types .` once
to get the types your editor needs.

`agent/` runs next to the agent and shares `protocol.mjs` with the plugin; its `state.mjs` keeps the
background requests. `src/bridge.ts` finds and answers requests through the Orca CLI, `src/worker.ts`
holds the state and saved secrets, and `src/panel.tsx` is what you see.

## Several fields in one request (preview)

A request can ask for several fields of one account, and one answer fills them all. This needs the preview
version: `npm install -g github:filipemarruda/orca-cofre#v0.3.0-rc.2`

```bash
orca-cofre request --app github.com --account work --field username=GH_USER --field password=GH_PASS \
  --why "sign in to publish" -- ./publish.sh
```

- `--field FIELD=NAME` puts a field in a variable. Repeat a field to fill more variables. A request has
  1 to 8 fields. `--account` is optional.
- **`username` and `email` are not masked in the output**: the agent can see them. Every other field is.
- **The panel of this plugin does not show these requests.** They need an answerer of your own that
  speaks version 2 of the protocol in [agent/protocol.mjs](agent/protocol.mjs). The messages of the command
  call it "your Cofre page". It must remove the spaces around each value, or the answer is refused.
- All the values of one answer together can have up to 8 KB.

## Sign in to a website (preview)

`fill` types the login into a page the agent has open, and presses the button. The agent never gets the
password: it learns whether the page was filled, whether the secret fields are gone, and where the page ended
(`https`, name and port, never the full address). It is in the same preview version and also needs an answerer
of your own.

```bash
orca-cofre fill --cdp http://127.0.0.1:9222 --app "Example" --account ana@example.com \
  --field email='#email' --field password='#password' --submit '#sign-in' \
  --why "download the invoice" --background
```

- It needs Node 22 and a Chromium browser (Chrome, Chromium) on the same machine with a local control port:
  `--remote-debugging-port=9222 --user-data-dir=FOLDER`, as recent versions of Chrome ignore the port without a
  profile folder of its own. Only `http://127.0.0.1:PORT` is accepted.
- The page must be `https` and stay open until you answer, up to 2 hours (`--timeout`). If the tab closes or
  goes to another site, the request ends. With more than one tab open, choose one with `--tab ID`.
- Each selector must match exactly one element. `password` goes only in a password field. Repeat a field to
  fill more places. Fields inside an `iframe` or a shadow DOM are not supported.
- The request carries the address the browser gave, not one the agent wrote. Before it types, the command
  checks the address and the fields again: if something changed, it fills nothing.
- A form that would put the password in the page's address (`GET`) is sent by `POST`.
- After up to 10 seconds, what is still in the page is erased, also where the page copied it. The secret
  fields are emptied too when the page is left, so that going back does not show them filled.

| Exit code | State | Meaning |
|---|---|---|
| 0 | `done` | Filled, and the secret fields are gone. With only `username` or `email` there are none, and `status` says so |
| 1 | `done` | Filled, but the secret fields were still there, the button could not be pressed, or the page changed halfway. What was typed in the secret fields was cleared |
| 2 | | Wrong use, or the page cannot be filled as asked; nobody was asked |
| 123 | `done` or `lost` | It may have been filled, but nobody saw how it ended. Read `status`: the page may still have the password |
| 124 | `expired` | Nobody answered in time |
| 125 | `moved` | The address, the tab or a field changed; nothing was filled |
| 125 | `lost`, or none | The browser, Orca or the terminal failed; nothing was filled |
| 126 | `declined` | The person declined |

No code proves that the login worked. The agent must look at the page before it says so or asks again.

**What it does not protect:** an agent that controls the browser could read the field at the moment it is
sent, or go on using the account once inside. This guards against accidents, not against an agent that means
harm or was fooled by a page. Read the address before you answer. While a request is open, do not record the
screen, video, traces or network traffic of that browser: the password would be in them.

[MIT](LICENSE)
