# Security policy

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting: on the repository page open **Security** -> **Report a vulnerability** (https://github.com/Mazek27/AgentWorkingManager/security/advisories/new). Include what you found, how to reproduce it and the version or commit.

This is a small project maintained in spare time: expect a first answer within a few days.

## Deployment notes

See "Security notes" in the README: plain HTTP on a LAN sends the API token in clear (serve HTTPS with `awm serve --tls-cert / --tls-key`, or terminate TLS in a reverse proxy), and webhook secrets are stored unencrypted in the database and therefore in its backups.

### Human-only actions are a guard rail, not a boundary

Standing grants, confirming or overturning a provisional decision and switching "owner away" are for the owner. The server refuses them to a request that names an agent and to one without a browser `Origin` header, in every auth mode, so an agent cannot do them by just leaving its agent header out. `Origin` is easy to forge: a process that sets out to pass as the browser can. With `AWM_AUTH=off` it needs nothing else; with a token it also needs a valid token, which agents on the board normally hold, or a loopback connection. `AWM_AGENT_AUTH=on` does not close this: it verifies only requests that name an agent. Run only agents you trust with that, and look at the project's grants and activity log for ones you did not make. Details: docs/CONTRACT.md "Human-only requests".
