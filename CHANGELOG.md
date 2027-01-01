# Changelog

The What's new screen inside agentoo shows this same list after each update — reopen it any time via the version number in the status bar. Newest release first. Also available in [Russian](CHANGELOG.ru.md).

## 1.5.207 — 2027-01-01

### New
- Export all your data in one download: System → Configuration → Export all data. You get a .tar.gz with a folder per project — every session as a JSON file, uploaded files, env files, ideas and automations — and a system folder with the library, settings, SSH public keys, Jira connections and the Telegram allowlist. Untick what you don't need (assets are usually the bulk, and the dialog shows how big); repositories, worktrees, tokens and private keys are never included.

## 1.5.206 — 2026-12-16

### Fixed
- Max concurrent sessions now holds even when the server briefly freezes. A pause of a minute or more could make agentoo lose count of the turns already running and start one past the limit — four sessions running under a limit of 3. A session over the limit now waits as Queued and starts as soon as a slot frees up.

## 1.5.205 — 2026-12-16

### New
- Flag a session to come back to it later, like flagging a message in Mail. Hover a session in a project's list and click the flag at the start of its row; it stays there, orange, until you click it again to remove it. Opening the session or a new answer from the agent never clears it.

## 1.5.204 — 2026-12-16

### Improved
- A message now names the files and Jira tasks you attached since the agent last heard from you, right in front of your text — also when it goes into a turn already running — so "here's the file" and the file reach the agent together. Helper agents are told about them too.
- Press Send while something is still uploading and the message waits for it, then goes out as soon as the file is in the session.

## 1.5.203 — 2026-12-15

### New
- "Used in this session": a panel beside the conversation lists every file and Jira task in the session — the ones you attached and the ones the agent opened itself — grouped by type, one line each. Click a row to open it: an image in the viewer, a task in its preview, any other file downloads. Hide the panel with its button, and it stays hidden; on a phone the same list opens from the header as a drawer.
- A message you send while the agent is working now goes into the work in progress: the agent reads it as soon as its current step finishes, instead of waiting for the whole turn to end. Helper agents working on part of the task are told too. A message in a different mode (Talk while the agent codes, say) still waits and runs after.

### Improved
- Files and Jira tasks belong to the session the moment you attach them — there is no tray above the message box any more. The agent can open them right away, even mid-turn, and every agent working at that moment is told they arrived (or that you removed one).
- Stop stops everything: a message the agent had not read yet stays in the conversation, marked as not read, and nothing runs on its own afterwards. Your next message starts the session again.
- In Telegram, tasks picked with 📎 Jira tasks are attached to the session straight away; the bot confirms what was added, with nothing more to press.

## 1.5.202 — 2026-12-13

### Improved
- Scrolling up through a long session now loads whole turns at once. Each work block arrives complete, with your message above it, instead of filling in a little at a time while nothing seems to change on screen. Opening a session shows the latest turn whole as well. Only an exceptionally long turn still loads in parts.

## 1.5.198 — 2026-12-10

### New
- The agent's Jira drafts now come to Telegram. In a session's topic, each new task, comment or description change the agent prepares is its own message under the agent's answer, showing what will be sent. Tap ✅ Create in Jira or Post comment to send it, 🗑 Discard to drop it, or ✏️ Edit to change the text first on the draft's page, which opens right inside Telegram. With several drafts, ▶ Send all sends them together.
- The message updates itself wherever the draft changes: sent from the app or by the agent, edited, or discarded. A draft the agent rewrites appears again under its newer answer.

## 1.5.197 — 2026-12-10

### New
- The agent can now work in Jira for you, in projects with Jira. Ask in your own words: "create a BE bug task for this, for Maksym", "move AB-12 to QA", "post a report on the tasks". It can create tasks, comment on them, change their fields, assign them and move them between statuses, and it looks up people and statuses itself. When a name or status could mean more than one, it asks instead of guessing.
- New tasks, comments and description changes start as drafts under the agent's reply, showing exactly what will be sent. Press Create in Jira or Post comment, edit the text first, discard it, or tell the agent to send it. With several drafts, Send all sends them together. Moving and assigning a task happen right away.
- Text the agent writes in Jira ends with a "— Agentoo" line, so your team can tell it from what you typed yourself.
- Every task the agent reads, creates or changes appears under its reply as a task card, with the same preview as tasks you attach, and stays in the session.
- In a project's Settings → Jira: turn the agent's Jira changes on or off, write instructions for your team (which project and issue type a backend bug goes to, the description template, labels, the language to write in), and check what your Jira account may do in each Jira project.

### Improved
- The agent only changes Jira within the project's Jira projects, and only in Code mode. In Talk mode it can read Jira but not change it.

## 1.5.196 — 2026-12-09

### Fixed
- The update instructions behind "How to update" (in the notification bell and System → Updates) now open in a panel that slides in from the right, as intended, instead of a sheet rising from the bottom of the screen.

## 1.5.195 — 2026-12-09

### New
- A session's turn is now one work block under your message instead of a long list of rows. While the agent works, it shows the current step, how many steps so far, how long it has been running, and the agent's own plan progress when it made one. When the turn ends, the same block says how long it worked, how many files it changed, the lines added and removed, and whether the last test run passed. The answer appears below it.
- Open a block to see every step on one line each: commands, files read, searches, edits with their +/− counts, thinking and delegated work. Open any step to see its full output, the exact diff, or the thinking. Several steps can be open at once, and they stay open while new steps arrive and after the turn finishes.

### Improved
- Errors that end a turn and the runner's own notices are shown right below the block, so you see them without opening anything.

## 1.5.194 — 2026-12-09

### Improved
- In Telegram, the 📎 Jira tasks button now sits right next to Open in app wherever that button is in a session topic of a project with Jira: under every answer, on the welcome message and on the status message while the agent works. No need to type /app or /task to reach the task picker.

## 1.5.193 — 2026-12-09

### New
- Attach Jira tasks from Telegram. In a session's topic, /task (or the new 📎 Jira tasks button next to Open in app, under /app) opens the same task picker as the web app, right inside Telegram: search, tabs, preview and several tasks at once. After you attach, it closes and the bot lists what will go with your next message, with a Send now button to send the tasks on their own.

### Improved
- The message box now shows everything waiting to go with your next message, wherever it was attached: a task attached from your phone appears in the web app too, and it leaves once a message takes it, whether you sent that message from the web or from Telegram.

## 1.5.192 — 2026-12-09

### Improved
- The Jira task picker now fits narrow windows and phones: long titles are shortened, and each task's preview button stays on screen.

## 1.5.190 — 2026-12-09

### New
- Jira integration. Add a Jira Cloud connection once in System → Jira (site, account email and API token; the token is checked with Jira and never shown again), then pick it in a project's Settings, optionally limited to some Jira projects or an extra JQL filter. Projects without Jira stay as they are.
- In a project with Jira, the message box's + button offers File… or Jira task…. The task picker lists tasks assigned to you, ones you viewed recently, or all of them, and searches by key (AB-1234), number or words from the title. Tick several at once and preview any of them before attaching.
- An attached task is saved into the session as a Markdown copy: description, details, subtasks, links and the latest comments. It is sent with your message, the agent is told about it, and it stays readable for the rest of the session. Attach more tasks with any later message. Click a task in the message box or under a sent message to see exactly the copy the agent got, with a link to open it in Jira.

### Improved
- A message can now be sent with only attachments, without typing anything.
- Text files with non-English characters (Russian, for example) no longer fail to attach now and then.

## 1.5.189 — 2026-12-08

### New
- System → Updates shows the version you're running, the latest release and when agentoo last checked, with a Check now button and a button that opens the update instructions.

### Improved
- The check for a new release now runs on the server every hour, even when no browser tab is open. A new version appears once in the notification bell, and its "How to update" button opens the update instructions from the README.

## 1.5.188 — 2026-12-08

### New
- Every code area now has a small copy icon: code blocks and inline code in agent replies, commands and tool output in the transcript, branch, commit and worktree in session details, paths in tables, and Docker and editor logs. A short commit copies as the full hash, and a shortened tool result copies in full.

## 1.5.187 — 2026-12-07

### New
- agentoo now checks every hour whether a newer release is out and shows a notification when one is; its button opens the update instructions from the README.

## 1.5.186 — 2026-12-07

### New
- The message box's mode switch has a new Auto option, now the default: for each message, a small model reads what you wrote, along with the agent's last reply, and decides whether the agent may make changes (Code) or should only reply (Talk). When it is unsure, or cannot decide, the message runs as Talk. The transcript shows what Auto chose and why, and Run as Code sends a message that was answered in Talk again as Code.
- Telegram topics have Auto too: the mode buttons under answers are now Auto · Code · Talk, /auto and /talk switch the mode (/qa still works), and new users and topics start in Auto.

### Improved
- Q&A mode is now called Talk, because it covers greetings, notes and feedback as well as questions. It works as before: the agent replies and changes nothing.

## 1.5.185 — 2026-12-06

### New
- Each allowed Telegram user can turn on "Auto-link new sessions" in System → Telegram: every session created after that also appears as its own topic in their Telegram chat, with sessions from automations included only if they choose.
- Compacting a session no longer leaves Telegram behind: the compacted session gets its own topic linked to the original, and both stay usable (without auto-link, the original topic offers a button to open it).

## 1.5.184 — 2026-12-06

### Improved
- In a session's Telegram topic, a live status message now shows what the agent is doing while it works: time, plan progress, running agents and recent steps, plus its latest thought if "Show agent thoughts" is on in System → Telegram. Stop is a button on it. When the turn ends it becomes a "done" summary whose step log can be expanded, and the answer arrives separately as before.
- The session page no longer shows empty "thinking" rows that opened to raw data.

## 1.5.183 — 2026-12-03

### Improved
- System → Telegram lets you choose what the bot chat's bottom-left button shows, agentoo itself or the command menu.
- A new /app command opens agentoo from the bot (a session's own page when used in its topic); the Open in app buttons under answers work either way.

## 1.5.182 — 2026-12-03

### New
- agentoo has a Telegram bot for driving sessions from your phone, set up under System → Telegram: the bot token, an allowlist of Telegram user IDs and agentoo's address. Anyone on the allowlist can run agents on the server, which is the same as shell access, so add only people you trust (the people already on it are told when the list changes); the Telegram section of the README walks through the setup.
- In the bot's private chat every session gets its own topic: /new [title] creates a session in a project and with an agent you pick, /sessions opens an existing one, text, photos and files (up to 20 MB) in a topic go to that session, /code and /qa switch its mode, /stop interrupts the turn, and any other /command is passed to the agent as your message.
- While a turn runs, the topic shows a live "Thinking…" preview of the agent's steps with a Stop button; the answer arrives as soon as the turn ends, even if you have already sent another message, with Open in app and mode buttons, and a stopped or failed turn says so, with the reason. Renaming a session renames its topic, a deleted session leaves a notice in its topic, and after downtime the bot sends the last three answers it missed.
- Once agentoo's address is set, the bot's menu button opens agentoo itself as a Telegram Mini App, on any device that can reach the server, for example with Tailscale on.

## 1.5.181 — 2026-12-03

### New
- A project's remote address can be changed in its Settings — the new address goes straight into the repository, so every session's git fetch and push use it.

## 1.5.180 — 2026-12-01

### Improved
- Pasting a long block of text (over 4,000 characters or 80 lines), like terminal logs, into the message box now attaches it to the message as a .txt file instead of filling the box, so it no longer runs into the message length limit.

### Fixed
- The message box no longer fades out while an attachment uploads or a message is sending — you can keep typing, and upload progress shows on the attachment itself.

## 1.4.179 — 2026-10-19

### New
- A session can be renamed: pick Rename in a project's session list, or click the session's title at the top of its page.

## 1.4.178 — 2026-10-19

### New
- A Compact session button in a session's header summarizes the whole conversation and opens a new session that starts from that summary, with a link back to the original, which stays untouched.
- Once a session has cost more than $1000, a banner above its history offers the same Compact session and start new one.

## 1.4.177 — 2026-10-15

### New
- The message box has a Code / Q&A switch next to the attach button: in Q&A the agent answers in the same session, with all its context, without changing anything, and the question is marked Q&A in the transcript.

### Improved
- The project list in a new tab and a project's Settings now show how much disk space the project's folder takes; Settings also splits out the repository and the session worktrees and has a Recalculate button.

## 1.4.176 — 2026-10-15

### Improved
- Database backups now keep the newest 5 by default (was 14), since each one is a full copy of the database; set BACKUP_RETENTION_COUNT to change it.

## 1.4.175 — 2026-10-15

### New
- agentoo now backs up its database every day and keeps the 14 newest backups, so lost data can be restored; the Backups section of the README shows how to restore one or take one by hand.

### Fixed
- The database now refuses a single command that would delete more than one project, the sessions, ideas or automations of more than one project, or the messages or attachments of more than one session, or empty any of those tables, so a stray script can no longer wipe agentoo's data.
- Sessions, and the git hooks and docker compose commands agentoo runs, no longer get agentoo's own database and Redis passwords, so a script an agent runs cannot use them to reach agentoo's live data.
- Tools like psql started in a session can no longer log in to agentoo's database through PostgreSQL's local socket without a password: the installer now sets PostgreSQL to ask for it there too, and logging in as the postgres administrator works as before.
- Deleting a project with a long history now takes moments instead of hours.
- agentoo's own database tests now refuse to run against anything but a throwaway test database.

## 1.4.174 — 2026-10-13

### Improved
- A project's sessions are now ordered by their last message instead of when they were created, and grouped under Today, Yesterday, a heading per earlier day and Older; the list shows when each one was last updated.
- A session's details popover now shows when the session was created.

## 1.4.173 — 2026-10-07

### New
- Claude Sonnet 5.5 and Haiku 5.5 can now be picked as an agent's or a session's model.

## 1.4.172 — 2026-10-07

### New
- Projects' Settings page now has a Git identity card to set the name and email agents commit as, stored in the project's own git config so hand edits and the card stay in sync.

## 1.4.171 — 2026-10-05

### New
- Project Automations: give a project a name, a cron schedule (daily, weekdays, weekends, chosen days, every N hours, or a custom expression) and a prompt, and each firing starts its own new session — pause and resume at any time, and review every past firing in a run history.

## 1.4.170 — 2026-10-04

### New
- A bell in the top bar collects unchecked session results and learning suggestions awaiting review, with a red dot while something is unread.

## 1.3.169 — 2026-10-04

### Improved
- New installs now start with agents and skills updated by Session learning; a library you already have is left as it is.
- The architect and frontend developer check the version of a library actually installed before relying on it, and the orchestrator confirms why a check failed before skipping it and that a push really landed.
- The browser skill measures layout bugs instead of judging them from a screenshot, and project conventions treat a pasted browser request as a live secret.

## 1.3.167 — 2026-10-04

### Improved
- Creating a session now opens it straight away, instead of leaving you on the sessions list.

## 1.3.166 — 2026-10-03

### Fixed
- Long links and other unbroken text in a session's history now wrap on a phone instead of letting the history scroll sideways.

## 1.3.165 — 2026-10-03

### New
- Pick an accent colour in Settings — main buttons, links, switches and checkboxes take it on, separate from the background colour, so the two can match or contrast.
- Status colours, like a failed session's red, keep their own meaning whatever accent colour you choose.

### Improved
- With a background colour or gradient on, hovers, selected items and open menus now carry a tint of that colour instead of plain grey.
- The project sidebar's bottom menu (Project settings) now sits on frosted glass too, like the menus above it.

## 1.3.161 — 2026-10-03

### Improved
- With a custom shell background on, the tabs and sidebar menus now sit on their own small frosted-glass panels.

## 1.3.160 — 2026-10-03

### Fixed
- SSH key cards no longer push their contents down when a card next to them is taller.

## 1.3.159 — 2026-10-02

### New
- A What's new screen appears after each update — reopen it via the version number in the status bar.

### Improved
- The full changelog is now also on GitHub, in CHANGELOG.md.

## 1.2.158 — 2026-10-02

### New
- Pick a background colour or gradient and an icon pattern for the app shell in Settings — the content area turns to frosted glass while one is active.

## 1.2.156 — 2026-10-02

### New
- Each project now has an Env files page (next to Docker in its sidebar) — store .env files there and they're copied into every new session's worktree automatically.

## 1.2.150 — 2026-10-02

### New
- Library can now run Session learning, which reviews recent sessions and proposes agents and skills.
- Proposed changes appear under Library → Suggested with a diff — apply or reject each one.

### Improved
- The Session learning schedule now defaults to UTC rather than guessing your timezone.

## 1.2.137 — 2026-10-01

### New
- Set the maximum number of sessions that can run at once, in System → Configuration.

## 1.2.136 — 2026-10-01

### Improved
- System prompt bodies in Library now render as live Markdown, like agent prompts and skills.

### Fixed
- Toned down the transcript's copy button so it doesn't compete with the time and model text.

## 1.2.135 — 2026-10-01

### New
- Copy any message in a session, and your own prompts now render as formatted Markdown.

### Improved
- The Ports page can now name the process behind a port without needing root access.
- Agent prompts and skill bodies in Library render as live Markdown too.
- System prompts moved into the Library page, alongside Agents and Skills.

## 1.2.134 — 2026-09-30

### New
- A new System → Usage page shows your Claude plan limits and what's consuming them.

## 1.2.133 — 2026-09-30

### New
- A new System → Docker page lists every container on the host, across all projects.

## 1.2.132 — 2026-09-30

### New
- A new System → Ports page shows which process owns each open port.

## 1.2.131 — 2026-09-29

### New
- The message composer shows a live Markdown preview, with a toggle for the raw source.

## 1.2.129 — 2026-09-27

### New
- A new System → Sessions dashboard lists every session across every project.

## 1.2.128 — 2026-09-27

### New
- Delete a session right from its header.

### Improved
- Every session now requires choosing an orchestrator agent.

## 1.2.127 — 2026-09-27

### Improved
- Starting a session now opens a dedicated dialog, and the Sessions list is a searchable table.

## 1.2.126 — 2026-09-27

### New
- Unsent messages are kept as a draft per session if you switch away and come back.

### Improved
- The status bar now says "Reconnecting…" when the connection drops, instead of a Live dot.

## 0.1.124 — 2026-09-27

### New
- The composer gained a Stop button for the running turn, and a session-details popover.

## 0.1.123 — 2026-09-26

### Improved
- The composer was redesigned, with image-preview tiles for attachments.

### Fixed
- Lined up the sidebar toggle and the new-tab button with the tab row.

## 0.1.122 — 2026-09-26

### Fixed
- Fixed open windows fighting over which tab row was active.

## 0.1.121 — 2026-09-26

### Fixed
- Fixed the session transcript jumping around or stalling while loading older messages.

## 0.1.120 — 2026-09-25

### Fixed
- Checkboxes in Library's agent and skill lists are back on the left, where they belong.

## 0.1.119 — 2026-09-25

### Fixed
- Fixed the Sessions page overflowing the screen on mobile.
- Docker service cards now have a consistent header on mobile.

## 0.1.118 — 2026-09-25

### Fixed
- Long session titles are now truncated instead of overflowing their row.

## 0.1.117 — 2026-09-25

### Improved
- The whole interface was redesigned with a cleaner, more consistent set of components.

## 0.1.116 — 2026-09-24

### New
- See every running code editor across sessions, with who's using it, and Stop/Open controls.

## 0.1.115 — 2026-09-24

### Fixed
- The installer no longer hangs under sudo, and now explains what the Cloudflare token is for.

## 0.1.114 — 2026-09-24

### New
- The installer can now set up HTTPS on your own domain automatically, via Let's Encrypt.

### Improved
- Every session's code editor now starts with sensible defaults — no welcome page, no AI chat.

## 0.1.109 — 2026-09-24

### New
- Sessions can open a built-in code editor in its own browser tab, scoped to that session's files.

### Fixed
- The editor launcher now shows a clear error if a restart fails, instead of hanging silently.

## 0.1.102 — 2026-09-22

### Improved
- Re-running the installer now also upgrades Claude Code, repairing a broken symlink if needed.

## 0.1.100 — 2026-09-22

### New
- Sessions show which model produced each message.

### Improved
- The model picker in Library now loads the real list of available models.

## 0.1.98 — 2026-09-16

### Fixed
- The browser skill no longer leaves stray output files in your project checkout.

## 0.1.97 — 2026-09-15

### Fixed
- Fixed the installer aborting during its Playwright setup step on a fresh server.

## 0.1.96 — 2026-09-15

### New
- Agents can now use browser and Docker skills during a session.

## 0.1.95 — 2026-09-14

### Fixed
- Fixed a project's Docker page losing track of containers scoped to a session's worktree.

## 0.1.93 — 2026-09-14

### Improved
- A session's Docker page can now target that session's own worktree, not just the project checkout.

## 0.1.91 — 2026-09-13

### New
- The installer now sets up Docker itself, keeping published container ports off the public internet.

## 0.1.90 — 2026-09-13

### New
- Each project now has a Docker page: detect, run, stream logs, and reach published ports.

## 0.1.89 — 2026-09-13

### New
- Preview an idea's generated prompt, and jump between an idea and the session it started.

## 0.1.88 — 2026-09-13

### Improved
- An idea's page now leads with the canvas; run settings moved behind a modal.

## 0.1.87 — 2026-09-13

### Fixed
- Fixed idea prompt generation stalling after one turn and sometimes losing the answer.

## 0.1.86 — 2026-09-11

### Improved
- The Ideas canvas now shows inline images and arranges itself, instead of manual ordering.

## 0.1.85 — 2026-09-08

### Fixed
- Fixed dropdown menus appearing behind an open dialog.

## 0.1.84 — 2026-09-08

### New
- A new Ideas page: lay out ideas on a canvas and hand one off to an autonomous session.

## 0.1.83 — 2026-09-07

### Improved
- Sessions in different projects now run their turns at the same time instead of queuing.

## 0.1.82 — 2026-09-07

### Fixed
- Fixed the transcript jumping when older messages loaded in above it.

## 0.1.81 — 2026-09-06

### Fixed
- Fixed the transcript fighting the page layout on a phone.

## 0.1.80 — 2026-09-06

### Fixed
- Sessions no longer break after a browser tab has gone stale.

## 0.1.79 — 2026-09-06

### Fixed
- Sessions now recover properly after a turn is cancelled or loses background work.

## 0.1.78 — 2026-09-06

### New
- Attach files to a message in a session.

### Fixed
- Attachment controls now announce the real file name to screen readers.

## 0.1.76 — 2026-09-05

### Improved
- Long transcripts now load in pages, and typing in the composer no longer lags.

## 0.1.74 — 2026-09-05

### Fixed
- Sessions recover instead of silently dying when the server runs low on memory.

## 0.1.72 — 2026-09-05

### Fixed
- New sessions now start from an up-to-date base branch instead of a stale checkout.

## 0.1.70 — 2026-09-05

### Improved
- The workspace now adapts to phones and tablets.

### Fixed
- Fixed messages failing to save when they contained certain special characters.

## 0.1.65 — 2026-09-04

### Improved
- Each transcript message now shows when it arrived.

## 0.1.64 — 2026-09-04

### New
- Export a session's transcript as a JSON file.

## 0.1.51 — 2026-09-03

### Improved
- The default agent roster now includes a tester agent, and orchestrators know their teammates.
- The built-in project-conventions skill now covers general rules, not one specific repo.

## 0.1.42 — 2026-09-03

### New
- The workspace now opens as a row of tabs, one per project, instead of a single view.

## 0.1.41 — 2026-09-02

### New
- Agents can lead a team of subagents, or work solo — set it in the agent editor in Library.

## 0.1.40 — 2026-09-02

### New
- First release: install agentoo on a bare server, add projects over SSH, and run AI agent sessions.
