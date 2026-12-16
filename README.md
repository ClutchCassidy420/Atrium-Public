# Atrium: a front end for Hermes Agent

[![tests](https://github.com/ClutchCassidy420/Atrium-Public/actions/workflows/tests.yml/badge.svg)](https://github.com/ClutchCassidy420/Atrium-Public/actions/workflows/tests.yml) [![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A private, installable web app for your AI agent.** Chat, a mission-control home screen, scheduled jobs, a notes graph, a
kanban board, approvals, phone notifications, a coding workspace, email, files, calendar and media, in one place, with real sign-in
and per-person data.
Built for [Hermes Agent](https://github.com/NousResearch/hermes-agent) and meant to run on your own hardware: no subscription,
no cloud account needed.

**Market → Plugins → Installed** shows the full Hermes inventory, including inactive plugins marked off. Open a plugin and choose **Plugin settings**
to edit the options it declares. Owners can also open these sections directly in Settings. Saved keys stay hidden.

When the host helper supports Hermes in **Settings → Server → Apps**, a successful Hermes update also checks plugins
and skills. Hermes’s automatic plugin update switch controls plugin installs. Skill updates are scanned first.
Market shows the last check and flags updates that need review.

**Market → Skills** lets you browse Hermes’s catalog, search other hubs and read a skill before installing it.
Owners can review a scan before installing. **Installed** and **Settings → Skills** share the same list and editor.
Locking a skill prevents the agent from changing it and keeps it available to use.

![Atrium home](docs/screenshots/home.png)

| Chat | Memory graph |
| --- | --- |
| ![Chat with tool activity](docs/screenshots/chat.png) | ![Notes as a graph](docs/screenshots/memory.png) |
| **Workflows** | **Kanban** |
| ![Scheduled jobs](docs/screenshots/workflows.png) | ![Kanban board](docs/screenshots/kanban.png) |
| **Server actions** | **Container updates and rollback** |
| ![Server updates: one list, confirmation in the row](docs/screenshots/server.png) | ![After an update: result line and Roll back](docs/screenshots/containers.png) |

Works on a phone, too, and installs as an app:

<img src="docs/screenshots/home-phone.png" alt="Atrium on a phone" width="260">

## Try it in two minutes (no agent needed)

The demo runs the real app against a small stand-in for Hermes, with made-up sample data.

```bash
pip install -r requirements.txt
python demo/run_demo.py
```

Open <http://127.0.0.1:8770> and sign in as `demo` / `demo-demo-demo`. Everything the demo creates lives in `demo/.demo-data/`
and is rebuilt on every start. Nothing real is read or sent anywhere.

Pages that need extra services are not part of the demo: the coding workspace (its sidecar), Email, Files and Calendar (a mailbox and a Nextcloud) and Media (a Jellyfin or Emby server).

## What is in it

- **Home**: the agent and the work on one screen: health, what needs you, today's focus, the radar of things to look at, the idea pipeline.
- **Chat**: one page for talking and coding. Streaming answers with tool activity, past chats, pictures and documents, voice in and read-aloud, approvals in place; projects and their coding chats in the same list.
- **Workflows**: scheduled jobs in plain words, with run now, pause, resume, history and the last answer.
- **Memory**: the agent's notes (an Obsidian-style vault) as a graph, with search.
- **Kanban**: a board for the agent's work and your ideas.
- **Coding chats** (inside Chat): projects, sessions, tool blocks, restore points, files, diffs, a terminal and a shared browser (needs the sidecar in `code-sidecar/`), plus the **Idea pipeline** page.
- **Email, Files and Calendar** (optional): a mailbox over IMAP and SMTP (one for the install, or each person connects their own, up to five), with images blocked until you choose to show them; and Nextcloud files and calendar over WebDAV and CalDAV, with a reminder you can set on an event.
- **Media** (optional): each person connects their own Jellyfin or Emby server and plays video and music in the page, with a continue-watching banner.
- **Chat extras**: emoji reactions from people and from the agent, and a UI kit (tables, dialogs, toasts) that new pages share.
- **Settings, Persona, Avatar, Systems**, notifications, and an optional approval gate for actions you want to confirm.
- **Server actions** (optional): install package updates, update Docker container groups (with a restore point, an automatic rollback if the new build is unhealthy, and a roll back button), reboot or shut down the machine from Settings, with confirmations and a cancel countdown, through a small helper that runs on the host (`host/`).

One login system with users and roles. Everything personal about an install (name, brand, pages, theme, secrets) lives in a separate
**instance folder**, so the same code runs for everyone. See [docs/FRAMEWORK.md](docs/FRAMEWORK.md).

## Install (about five minutes)

You need [Docker](https://docs.docker.com/get-docker/) (Docker Desktop on Windows or Mac, Docker Engine on Linux). Then:

```bash
git clone https://github.com/ClutchCassidy420/Atrium-Public.git Atrium
cd Atrium
docker compose up -d --build
docker compose logs atrium
```

1. The last command prints a **setup code** (like `K7QH-2MXD`).
2. Open <http://localhost:8000>. It sends you to a setup page: paste the code and choose your username and password.
3. Sign in. That's it.

Nothing else to create or edit first. By default the app answers only on this computer.

**Connect your agent:** copy `.env.example` to `.env`, fill in your Hermes address and key, and run `docker compose up -d` again.
Without an agent the app still starts; the pages that need one say so.

**More:** email, files and calendar, phone notifications, reaching it from other devices, updating, backups and a hardened
server setup are in [docs/INSTALL.md](docs/INSTALL.md). Want to look around first? Use the [demo](#try-it-in-two-minutes-no-agent-needed).

Read [docs/FRAMEWORK.md](docs/FRAMEWORK.md) before exposing it to anyone. Run `pip install pytest` and then `pytest` to check your copy.

## Status

Early and used daily by its author, on one setup. Expect rough edges. Issues and ideas are welcome.

## About

Atrium is **free, open-source software under the [MIT License](LICENSE)**. Use it, copy it, change it, share it and even sell it, for any
purpose, with no fee. Copyright (c) 2026 Joseph Price / RezWorks Studios.

**No warranty, no liability.** Atrium is provided "as is", without warranty of any kind, and its author and contributors are not liable
for any claim, damage or loss that comes from using it (the full wording is in [LICENSE](LICENSE)). It connects to an AI agent that can
read files and take actions, so you run it, and decide what it may do, at your own risk.

Version 1.0.1 was briefly released under the AGPL-3.0; everything from 1.1.0 on is MIT again (see the [changelog](CHANGELOG.md)).
Atrium is independent of, and not affiliated with or endorsed by, Nous Research. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for
what it is built with.

### Server checks

Owners can run Hermes doctor and security audit from Settings > Server or view a bounded excerpt of recent agent logs. Credential-like lines are filtered. Treat remaining output as private.

### Tool groups

Owners can filter and switch Hermes toolsets in Settings > Tool groups. Each row shows its platform and any missing setup. Enabling a group may start provider installation.

### Usage

Settings > Usage shows owners server-wide sessions, calls and input and output tokens by model and day for the last 7, 30 or 90 days. No billing information is forwarded.

### Memory controls

Settings > Memory puts the built-in note and user profile switches, their character limits and automatic conversation compression above the memory graph. Changes apply server-wide.

### Display mode and text size

Settings > Appearance lets each browser use light, dark or automatic mode and four text sizes. Automatic follows the device. The saved account palette is retained for dark mode.

### Archived chats

Settings > Archived chats lists conversations you can access and lets you restore them. Owners can opt into server-wide auto-archiving after a chosen idle period. Pinned sessions are exempt. This leaves deletion and retention settings untouched.

### Chat context meter

The composer shows the last measured prompt and completion as a percentage of a matching configured model window. Hover for tokens. Unknown limits show just the count. Chats without a measurement omit the meter.

### Chat display

Settings > Appearance controls thinking sections supplied in replies, tool detail, folded diff blocks, reopening the last chat and local destination cards for paragraph links. Previews never fetch external content. Text size follows the device reading preference.
