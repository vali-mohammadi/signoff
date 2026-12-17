# Security

## Tokens

Tokens live in `signoff.config.json`, which git ignores. Never commit one or paste one into an issue.

## Reporting a problem

Report security problems privately through a [GitHub security advisory](https://github.com/vali-mohammadi/signoff/security/advisories/new). If that is not available to you, open an issue that says you have a security report, without the details, and you will be contacted.

## Scope

This is a reference implementation, not a hardened service. The token is not production authentication, sign-in was tested against a mock provider only, and the audit log is not signed or chained. See "Known gaps" in the README.
