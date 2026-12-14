# Contributing

Thanks for your interest in Chimera Desktop.

## Reporting bugs

Open an issue with: app version (shown in the sidebar), OS, what you did,
what you expected, and what happened. Screenshots help, but please do not
post private community content or credentials.

## Development

```bash
npm install
npm start   # run in development
npm test    # smoke tests (live API + local mock node)
```

Packaging: `npm run dist:win-zip` (Windows portable zip, build on Windows)
and `npm run dist:linux` (Linux AppImage). See ARCHITECTURE.md for the
design and known gaps before larger changes.

## Pull requests

Keep changes focused, run `npm test`, and describe the user-visible effect.
The forum backend lives in a separate repository; this app only calls its
public API.

中文：报 bug 请附版本号、系统、复现步骤；改代码前先看 ARCHITECTURE.md，
提交前跑 npm test。
