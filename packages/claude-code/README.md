# @spk/claude-code

Claude Code adapter and slash commands for SessionPack.

- Requires the global `spk` binary (`npm install -g sessionpack`) before enabling hooks.
- Hooks call the shared `spk hook --agent claude-code --event ...` entry.
- Hooks fail soft and the shared entry has an internal 280ms deadline.
- No hook calls an LLM or a cloud service.
- SessionPack data stays in `<workspace>/.spk/`.

See the root README for marketplace installation and acceptance status.
