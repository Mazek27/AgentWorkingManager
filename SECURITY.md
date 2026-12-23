# Security policy

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting: on the repository page open **Security** -> **Report a vulnerability** (https://github.com/Mazek27/AgentWorkingManager/security/advisories/new). Include what you found, how to reproduce it and the version or commit.

This is a small project maintained in spare time: expect a first answer within a few days.

## Deployment notes

See "Security notes" in the README: plain HTTP on a LAN sends the API token in clear (serve HTTPS with `awm serve --tls-cert / --tls-key`, or terminate TLS in a reverse proxy), and webhook secrets are stored unencrypted in the database and therefore in its backups.
