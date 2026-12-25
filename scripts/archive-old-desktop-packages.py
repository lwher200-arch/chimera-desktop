#!/usr/bin/env python3
"""Archive non-current desktop packages out of the forum public dir.

Run AFTER the new release manifest (public/desktop-update.json) points at
the new version and the new packages are in place. Moves every
app-v*.asar / renderer-v*.asar that is not the manifest's current version,
plus stale manifest copies inside public/desktop/, into a non-public
archive dir (0700) with a move manifest. Never moves the current version.
Idempotent. stdout is a single JSON object; notes go to stderr.
Exit codes: 0 ok, 1 runtime/abort, 2 usage.
"""
import argparse
import hashlib
import json
import os
import shutil
import sys
import time


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fail(msg):
    print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False))
    print(msg, file=sys.stderr)
    return 1


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--public-dir", required=True,
                    help="forum public dir containing desktop-update.json and desktop/")
    ap.add_argument("--archive-dir", default=None,
                    help="non-public archive dir (default: <public-dir>/../archive-desktop-old-asar)")
    ap.add_argument("--dry-run", action="store_true",
                    help="report what would move, move nothing")
    args = ap.parse_args()

    public = os.path.abspath(args.public_dir)
    archive = os.path.abspath(args.archive_dir) if args.archive_dir else os.path.join(
        os.path.dirname(public), "archive-desktop-old-asar")
    if archive == public or archive.startswith(public + os.sep):
        return fail("archive dir must be outside public dir")

    manifest_path = os.path.join(public, "desktop-update.json")
    try:
        with open(manifest_path, encoding="utf-8") as f:
            manifest = json.load(f)
    except (OSError, ValueError) as e:
        return fail(f"cannot read manifest {manifest_path}: {e}")

    version = manifest.get("version")
    if not version:
        return fail("manifest has no version; aborting")
    renderer = manifest.get("renderer") or {}
    renderer_version = renderer.get("version") or version

    desktop = os.path.join(public, "desktop")
    current = {
        os.path.join(desktop, f"app-v{version}.asar"): manifest.get("sha256"),
        os.path.join(desktop, "renderer", f"renderer-v{renderer_version}.asar"):
            renderer.get("sha256"),
    }
    # Assert current packages exist and match the manifest before touching
    # anything; a mismatch means the release is half-done, do not archive.
    for path, want_sha in current.items():
        if not os.path.isfile(path):
            return fail(f"current package missing: {path}; aborting")
        if want_sha and sha256_of(path) != want_sha:
            return fail(f"current package sha256 mismatch vs manifest: {path}; aborting")

    candidates = []
    for sub, prefix in ((desktop, "app-v"), (os.path.join(desktop, "renderer"), "renderer-v")):
        if not os.path.isdir(sub):
            continue
        for name in sorted(os.listdir(sub)):
            path = os.path.join(sub, name)
            if name.startswith(prefix) and name.endswith(".asar") \
                    and os.path.isfile(path) and path not in current:
                candidates.append(path)
    # Stale manifest copies inside desktop/ (live manifest is public root).
    for name in ("desktop-update.json", "renderer-update.json"):
        path = os.path.join(desktop, name)
        if os.path.isfile(path):
            candidates.append(path)

    entries = []
    for path in candidates:
        entries.append({
            "from": path,
            "rel": os.path.relpath(path, public),
            "size": os.path.getsize(path),
            "sha256": sha256_of(path),
        })

    moved = []
    if candidates and not args.dry_run:
        stamp = time.strftime("%Y%m%d-%H%M%S")
        dest_root = os.path.join(archive, stamp)
        os.makedirs(dest_root, mode=0o700, exist_ok=True)
        os.chmod(archive, 0o700)
        for entry in entries:
            dest = os.path.join(dest_root, entry["rel"])
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            if os.path.exists(dest):
                return fail(f"archive destination already exists: {dest}; aborting")
            shutil.move(entry["from"], dest)
            entry["to"] = dest
            moved.append(entry)
        manifest_out = os.path.join(archive, f"MOVE-MANIFEST-{stamp}.json")
        with open(manifest_out, "w", encoding="utf-8") as f:
            json.dump({"archived_at": stamp, "current_version": version,
                       "entries": moved}, f, ensure_ascii=False, indent=2)
        os.chmod(manifest_out, 0o600)
    else:
        moved = entries

    print(json.dumps({
        "ok": True,
        "dry_run": args.dry_run,
        "current_version": version,
        "renderer_version": renderer_version,
        "archive_dir": archive,
        "candidates": len(entries),
        "moved": moved if not args.dry_run else [],
        "would_move": moved if args.dry_run else [],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
