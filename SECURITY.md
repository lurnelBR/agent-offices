# Security

## Reporting

Please report vulnerabilities privately through GitHub's private
vulnerability reporting on this repository (Security → Report a
vulnerability) if it is enabled. If it isn't, open an issue that says
only that you have a security report and how to reach you — never paste
tokens, keys, or exploit details into a public issue.

## Deployment notes

The bridge can trigger real work in your agents, so treat it like an
admin API:

- Bind to loopback or your tailnet/VPN by default. The server refuses a
  non-loopback bind without a token unless you explicitly override it.
- Set both `AGENT_OFFICES_TOKEN` (agent credential) and
  `AGENT_OFFICES_HUMAN_TOKEN` (approvals), with different long random
  values, before exposing it anywhere else. With one shared token,
  whoever can ask can also answer.
- Put TLS in front of it (reverse proxy) before any non-local exposure;
  tokens are bearer credentials.
- State files contain decision context and notes; they are written
  `0600` and gitignored by default names — keep them out of repos and
  backups you share.
