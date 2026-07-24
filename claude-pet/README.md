# Claude Pet

A little desktop companion that watches Claude Code work. She sits on top of
your other windows, reads what Claude is doing right now, and reacts to it.

She reads `~/.claude/projects/**/*.jsonl` — the transcripts Claude Code already
writes on your machine — and nothing else. No network, no accounts, no
telemetry. macOS only for now.

## Run

```bash
npm install
npm run pet
```

Drag her anywhere to move her. Click to boop (heart eyes, sparkles) and jump to
the Claude app. Hover for a happy face and a wiggle. Right-click for the menu:
bubble auto / pinned / hidden, Open Claude, Quit.

Her position and bubble mode persist in `~/.claude/pet/window.json`.

## Tell her your name

She has idle chatter. If you tell her your name she will occasionally use it.

Create `~/.claude/pet/config.json`:

```json
{ "name": "Sam" }
```

Or set `CLAUDE_PET_NAME=Sam` before launching. Leave it unset and she never says
a name at all.

## Start her at login

```bash
node claude-pet/install-launch-agent.mjs
```

She starts with your session and respawns if she dies. To stop that:

```bash
node claude-pet/install-launch-agent.mjs --remove
```

## What she reacts to

She follows the phase of whatever Claude Code session is active: reading,
thinking, working, wrapping up, done, idle. Long turns get their own reactions.
If more than one session is running she follows the busiest one.

## Notes

- macOS only. The overlay behaviour and the launch agent are both AppKit
  specific.
- She needs Claude Code to have run at least once, so there is a transcript
  directory to read.
- She never sends anything anywhere. Everything she knows is already on your
  disk.
