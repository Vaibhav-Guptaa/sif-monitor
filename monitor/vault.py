"""Keep the monitor's stored data encrypted in the public repo:  python3 monitor/vault.py seal | open | status

The repo is public, so the data the nightly job keeps between runs (portfolio snapshots, AUM log, AMFI monthly
files, reference tables and filing PDFs) is stored as encrypted files in data/vault/ instead of readable files.
  open   decrypt data/vault/*.bin into data/monitor/ (run before monitor/run.py or any local work)
  seal   encrypt those data files into data/vault/ (run before committing); unchanged files keep their bytes,
         so a commit only touches files whose content changed
  status show how many files each side holds

Key: 32 random bytes, base64, from the DATA_KEY environment variable (the GitHub secret of the same name) or,
on a local machine, the file ~/.config/sif-monitor/data_key. It is never stored in the repo. Each file is
AES-256-GCM encrypted; its file name is an HMAC of its path, so names do not reveal fund names either.
The dashboard is unaffected: build_site.py still seals what the page shows with the access codes.
"""
from __future__ import annotations

import base64
import gzip
import hashlib
import hmac
import os
import secrets
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "monitor"
VAULT = ROOT / "data" / "vault"
KEYFILE = Path.home() / ".config" / "sif-monitor" / "data_key"
AAD = b"sif-monitor-vault-v1"
# what the repo keeps between runs (everything else under data/monitor is rebuilt each run)
KEEP = ["portfolios/**/*", "ref/**/*", "raw/groww_aum.csv", "raw/amfi_sif_monthly.csv", "raw/amfi_monthly/**/*"]
SKIP = {".DS_Store"}


def key() -> bytes | None:
    k = os.environ.get("DATA_KEY", "").strip()
    if not k and KEYFILE.exists():
        k = KEYFILE.read_text().strip()
    if not k:
        return None
    b = base64.b64decode(k)
    if len(b) != 32:
        sys.exit("DATA_KEY must be 32 bytes, base64-encoded")
    return b


def plain_files() -> dict[str, Path]:
    out = {}
    for pat in KEEP:
        for p in DATA.glob(pat):
            if p.is_file() and p.name not in SKIP and "__pycache__" not in p.parts:
                out[p.relative_to(DATA).as_posix()] = p
    return out


def name_for(k: bytes, rel: str) -> str:
    return hmac.new(k, rel.encode(), hashlib.sha256).hexdigest()[:24] + ".bin"


def decrypt(k: bytes, blob: bytes) -> tuple[str, bytes]:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    raw = gzip.decompress(AESGCM(k).decrypt(blob[:12], blob[12:], AAD))
    rel, _, body = raw.partition(b"\n")
    return rel.decode(), body


def encrypt(k: bytes, rel: str, body: bytes) -> bytes:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    iv = secrets.token_bytes(12)
    return iv + AESGCM(k).encrypt(iv, gzip.compress(rel.encode() + b"\n" + body, 9, mtime=0), AAD)


def safe(rel: str) -> Path:
    p = (DATA / rel).resolve()
    if DATA.resolve() not in p.parents:
        raise ValueError("refusing path outside data/monitor: " + rel)
    return p


def seal(k: bytes) -> None:
    VAULT.mkdir(parents=True, exist_ok=True)
    files, want, changed = plain_files(), set(), 0
    for rel, p in sorted(files.items()):
        body, out = p.read_bytes(), VAULT / name_for(k, rel)
        want.add(out.name)
        if out.exists():
            try:
                if decrypt(k, out.read_bytes()) == (rel, body):
                    continue
            except Exception:
                pass
        out.write_bytes(encrypt(k, rel, body)); changed += 1
    gone = [b for b in VAULT.glob("*.bin") if b.name not in want]
    for b in gone:
        b.unlink()
    print(f"vault sealed: {len(files)} files, {changed} written, {len(gone)} removed")


def open_(k: bytes) -> None:
    n = w = 0
    for b in sorted(VAULT.glob("*.bin")):
        rel, body = decrypt(k, b.read_bytes()); n += 1
        if name_for(k, rel) != b.name:
            raise ValueError("vault file name does not match its content: " + b.name)
        p = safe(rel)
        if p.exists() and p.read_bytes() == body:
            continue
        p.parent.mkdir(parents=True, exist_ok=True); p.write_bytes(body); w += 1
    print(f"vault opened: {n} files, {w} written")


def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    k = key()
    has_vault = VAULT.exists() and any(VAULT.glob("*.bin"))
    if cmd == "keygen":   # writes a new local key file; never prints it
        if KEYFILE.exists():
            sys.exit(f"{KEYFILE} already exists")
        KEYFILE.parent.mkdir(parents=True, exist_ok=True)
        KEYFILE.write_text(base64.b64encode(secrets.token_bytes(32)).decode() + "\n")
        KEYFILE.chmod(0o600)
        print("new key written to", KEYFILE)
    elif cmd == "open":
        if k is None:
            if has_vault:   # stop here: running on without the data would publish an empty dashboard
                sys.exit("data/vault has encrypted data but DATA_KEY is not set: stopping so the live site stays as it is")
            print("no DATA_KEY and no vault: nothing to open")
        else:
            open_(k)
    elif cmd == "seal":
        if k is None:
            sys.exit("DATA_KEY is not set")
        seal(k)
    else:
        print(f"key: {'set' if k else 'not set'}; vault files: {len(list(VAULT.glob('*.bin'))) if VAULT.exists() else 0}; "
              f"data files to keep: {len(plain_files())}")


if __name__ == "__main__":
    main()
