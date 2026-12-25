# Publishing checklist (your step — nothing here is automated)

This repo is prepared locally and **not published**. To share it:

1. **Pick the name/owner.** Default: `agent-offices`. Rename in
   `package.json` + README title if you want another name. Check the name
   is free on GitHub (and npm, if you ever plan to publish there — the
   `files` allowlist in `package.json` already limits a tarball to
   `src/`, `examples/`, the architecture doc, assets and changelog).
2. **Set the license holder.** `LICENSE` says "Agent Offices contributors" —
   replace with your name/handle if you prefer.
3. **Scrub check.** Secret-shaped strings should return nothing; the word
   scan after it will hit legitimate code (`apiKey`, `token`, …) — read
   every hit and confirm it is a name/placeholder, not a value:
   ```bash
   grep -RInE 'sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-|AIza[0-9A-Za-z_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY' \
     --exclude-dir=.git --exclude='*.gif' --exclude='*.png' . || echo "no secret shapes"
   grep -RInE 'api[_-]?key|secret|token|password' \
     --exclude-dir=.git --exclude='*.gif' --exclude='*.png' .
   git status --short        # nothing staged you don't recognize
   git log --all --oneline   # confirm history contains only this project
   ```
   Also grep for your own name/handle, employer, machine names and local
   paths, and eyeball `docs/assets/` for anything personal in the frames.
4. **Commit, then create the GitHub repo** (empty, no README/license —
   they exist here), then:
   ```bash
   git add -A
   git commit -m "Agent Offices 0.1.0"
   git branch -M main
   git remote add origin https://github.com/<you>/agent-offices.git
   git push -u origin main
   ```
   After the repo exists, add its URL as `repository` (and `homepage` /
   `bugs` if you want them) in `package.json` and commit that.
5. **Repo settings:** add topics (`ai-agents`, `claude`, `pixel-art`,
   `human-in-the-loop`), enable Issues, optionally Discussions, and turn
   on private vulnerability reporting (Settings → Security) so
   `SECURITY.md` points at something real. Confirm the CI workflow runs
   green on the first push.
6. **First release:** tag `v0.1.0`, use the `CHANGELOG.md` 0.1.0 section
   as release notes, attach a screenshot/GIF of the demo.
7. **Art:** if you add pixel art, only ship art you created or that is
   licensed for redistribution; credit it in the README.

## Before announcing

- [ ] `npm test` green (and CI green on GitHub)
- [ ] Demo loads from a clean clone (`npm start`, Node ≥ 18 only)
- [ ] README GIF re-captured from the actual demo (not a mock render)
- [ ] No personal names, accounts, tasks or data anywhere in the tree
- [ ] README quick-start followed literally by someone who isn't you
