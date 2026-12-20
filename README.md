<p align="center">
  <img src="docs/images/hero.png" alt="fluxer-agents: a Fluxer server where each channel is a Claude Code agent working on a task" width="100%">
</p>

<h1 align="center">fluxer-agents</h1>

<p align="center">
  <b>Every task gets its own channel, with its own Claude Code agent.</b><br>
  Run a dozen at once, and manage them all from your phone.
</p>

---

fluxer-agents turns a [Fluxer](https://fluxer.app) server (a self-hosted, Discord-like chat) into a workspace for one project. Each text channel you create starts a [Claude Code](https://code.claude.com) agent in that project's folder. You talk to it like a teammate, and it answers in the channel.

## Why

### Starting a task is creating a channel

<img src="docs/images/new-task.png" alt="Creating #fix-export and the agent's first reply" width="100%">

Want to fix a bug, research a library or try a design idea? Create a channel like `#fix-export`, say what you want, and an agent gets to work in your project. When you're done, delete the channel.

### Many tasks at once, without losing track

<img src="docs/images/parallel.png" alt="A sidebar of task channels with new replies and one agent still typing, and that agent's reply a minute later" width="100%">

The sidebar shows every task. Bold channels have a new reply, and typing dots show which agents are still working. No more cycling through terminal tabs to find the one that's waiting on you.

### Step away, and it keeps going

<img src="docs/images/phone.png" alt="A push notification for a finished task, and the agent's reply in the Fluxer mobile app" width="100%">

Agents keep working while you're gone. You get a push notification when one finishes or needs you, and you can answer from your phone.

### Unblocking an agent takes one tap

<img src="docs/images/one-tap.png" alt="A permission prompt with ✅/❌ and a question with number reactions" width="100%">

Permission prompts come with ✅ and ❌. Questions come with numbered options. Replying with text instead means "no, do this instead".

### Tasks build on each other

<img src="docs/images/handoff.png" alt="An agent reading another channel's findings before implementing them" width="100%">

Agents can read the other channels, so "add the search that #research-search recommended" just works. No copy-pasting between sessions.

### Every agent is a real Claude Code session

<img src="docs/images/terminal.png" alt="The #tag-filter agent's Claude Code session in its zellij tab, with a tab for each channel" width="100%">

You never need to leave the chat, but nothing is hidden behind it. Each agent runs in its own zellij tab, so if you ever want to debug something, see exactly what an agent did, or step in at the terminal, `zellij attach fa-<server-name>` takes you there.

### Every machine, every project, every task, in one app

<img src="docs/images/tree.png" alt="The Fluxer app signed in to two machines, each with its own projects and task channels" width="100%">

Each machine runs its own Fluxer and agents, on its own code. The Fluxer app signs in to all of them at once, so you can follow features across projects and machines from one place.

### Every conversation stays

Each task's history lives in its channel and is searchable. Come back days later and pick up where you left off.

## A small bridge on top of a real chat app

<img src="docs/images/bridge.png" alt="Fluxer, the fluxer-agents daemon and Claude Code, side by side" width="100%">

fluxer-agents doesn't ship its own UI or agent. Fluxer does the chat, the mobile apps, notifications, search and files. Claude Code does the work. The daemon just connects the two, so there's little to maintain, little to break, and you can read all of it in an afternoon.

## Getting started

It runs on Linux and macOS, and on Windows through WSL2. You need [Bun](https://bun.sh), Docker with Compose, [zellij](https://zellij.dev) 0.46 or newer, and [Claude Code](https://code.claude.com), signed in. On Linux, Claude Code's sandbox also needs `bwrap` and `socat`, and the daemon uses `script` from util-linux.

Messages reach the agents through Claude Code [Channels](https://code.claude.com/docs/en/channels), so Channels must work on your account. On Team and Enterprise plans, an Owner turns them on under Organization settings → Claude Code → Channels. They also stop working if telemetry is turned off with `DISABLE_TELEMETRY`, `DO_NOT_TRACK`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` or `CLAUDE_CODE_DISABLE_FEATURE_FLAGS`, in your environment or in a settings file. If an agent prints "Channels are not currently available" when it starts, one of these is the reason.

### 1. Run Fluxer

Copy `infra/fluxer/.env.example` to `infra/fluxer/.env`, and set `FLUXER_DOMAIN` to the name you'll open Fluxer at: `localhost` if you'll only use it on this machine. Then start it and get its setup token:

```sh
docker compose -f infra/fluxer/compose.yaml up -d
docker compose -f infra/fluxer/compose.yaml exec fluxer fluxerd setup-token
```

Open `http://<FLUXER_DOMAIN>:8091` and follow the setup wizard, which creates your account. Accept the push relay step if you want notifications in the Fluxer mobile apps. Attachments are deleted after a while by default; you can turn that off in the admin panel.

### 2. Reach it from your phone (optional)

The simplest way is [Tailscale](https://tailscale.com). Use this machine's tailnet name as `FLUXER_DOMAIN`, and serve the port on your tailnet:

```sh
sudo tailscale serve --bg --http 8091 http://127.0.0.1:8091
```

If the tailnet name resolves to another local address on this machine, such as `127.0.1.1` in `/etc/hosts`, publish the port there too, in a `compose.local.yaml` that `.env.example` explains how to load.

### 3. Run fluxer-agents

```sh
bun install
bun run cli login --url http://<FLUXER_DOMAIN>:8091
bun run cli install-service
```

`login` signs in to Fluxer as you and keeps the session token in `~/.local/state/fluxer-agents/`. `install-service` runs the daemon in the background: as a systemd user service on Linux, and as a launch agent on macOS. On Linux, run `loginctl enable-linger $USER` if it should keep running while you're logged out. To run it in the foreground instead, use `bun run cli start`.

### 4. Start a project

Create a server in Fluxer. The daemon adds a `#project` channel to it: set that channel's topic to your project's folder, such as `/home/you/code/app`. Then add a text channel for your first task, and say what you want in it.

## Using it

### Projects and tasks

Every server you own is a project, and `#project`'s topic says where its files are. If the folder is missing or the path is wrong, the daemon says so in `#project`.

Every other text channel is a task with its own agent. Creating the channel starts the agent, in its own zellij tab of the session `fa-<server-name>`, with the project folder as its working directory. Each agent gets its own bot, so its replies show its channel's name. Renaming the channel renames the bot and tab, and the channel's topic is part of the agent's instructions.

Deleting a channel stops its agent. Fluxer allows 25 bots per account, so the bot isn't deleted: it's kept and given to the next channel you create.

### Talking to agents

What you write in a channel goes to its agent, and the agent answers there. To bring in another agent, @mention it in any channel and it answers where you mentioned it. Agents can read each other's channels and mention each other, and they also see messages from other bots in their channel, such as integrations.

Files work both ways. What you attach is downloaded for the agent, and agents can attach files from the project or their temp folder.

While an agent works, its bot shows as typing. If its turn ends because of an error, such as a usage limit or an expired login, the bot posts the error in the channel.

### When an agent needs you

Agents run in Claude Code's auto mode, so routine work doesn't wait for you. When something does need your approval, it's posted as a message with ✅ and ❌ reactions. If you write a message instead of reacting, that counts as "no", and your message tells the agent what to do instead.

When an agent asks you to choose between options, the question is posted with a numbered reaction for each one. Tap one, or reply with your own answer. For questions that take several answers, tap the numbers and then ✅.

### What agents can do

Shell commands run in Claude Code's sandbox. They can write in the project folder and in the agent's own temp folder, `/var/tmp/fluxer-agents/<channel-id>`, and they can use the network. Your MCP servers, from `~/.claude.json` and the project's `.mcp.json`, are allowed without asking.

## pi agents

A channel can run [pi](https://pi.dev) instead of Claude Code: put `[pi]` in its topic, or `[pi provider/model]` to pick a model. Changing the tag restarts the agent once it's idle. Each harness keeps its own conversation, so switching back picks up where the Claude Code agent left off.

pi has no sandbox or permission prompts, so a pi agent runs commands as you. Its instructions ask it to check with you before anything destructive, but nothing enforces that. It has your MCP servers through [pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter), but not Claude Code's built-in ones like Claude in Chrome, and it can't ask questions with reactions.

pi needs to be on the service's `PATH` and signed in to a provider. It's tested with pi 0.85.1.

## How it works

<img src="docs/images/architecture.png" alt="Fluxer talks to the fluxer-agents daemon, which talks over a unix socket to a channel server and hooks inside each agent's Claude Code" width="100%">

The daemon (`src/daemon/`) listens to Fluxer as you. It creates a bot and a zellij tab for each channel, routes messages, and posts permission prompts and questions. It also runs the agents' chat tools, so bot tokens never leave it.

Each agent's claude loads a small [channel](https://code.claude.com/docs/en/channels-reference) MCP server (`src/channel/server.ts`) that passes messages in, and tool calls and permission prompts out, over a unix socket. Claude Code hooks (`src/agent/hook.ts`) report when a turn ends or fails, keep the typing indicator accurate, and relay questions. `src/agent/launch.ts` starts claude with the right flags and resumes the same conversation after a restart. For pi agents, `src/agent/pi-extension.ts` does the work of the channel server and the hooks.

The daemon's state is in `~/.local/state/fluxer-agents/`. Its logs are in `journalctl --user -u fluxer-agents` on Linux, and in `~/Library/Logs/fluxer-agents.log` on macOS.

## Limitations

Channels are a research preview in Claude Code, so agents start with `--dangerously-load-development-channels`. The daemon accepts that warning, and the folder trust prompt, for them.

Fluxer allows 25 bots per account, and creating more than 10 in an hour is rate limited. A deleted channel's bot is reused, so this is a limit on channels that exist at the same time.

Changing `#project`'s path doesn't move running agents. Close an agent's tab and it starts again in the new folder.

Messages you send while the daemon is down aren't delivered when it comes back.

## License

fluxer-agents is an independent project, not affiliated with Fluxer or Anthropic.


[MIT](LICENSE)
