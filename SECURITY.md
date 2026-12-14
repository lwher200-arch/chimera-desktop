# Security Policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Contact the
maintainer through the Chimera community (https://forum.coldhao.win) or
GitHub private vulnerability reporting if enabled on this repository.

## Supported versions

Only the latest release is supported. Please update before reporting.

## Notes

- The app never stores your forum password locally; it is exchanged for a
  session token at login.
- Session tokens are kept in the OS-backed encrypted store provided by
  Electron safeStorage where available.
