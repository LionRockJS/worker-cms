"""Hash release members relative to pinned directory descriptors (POSIX openat)."""

import hashlib
import json
import os
import stat
import sys


def walk(directory_fd, prefix, digest):
    # Match JavaScript Array.sort() ordering and JSON.stringify() framing.
    for name in sorted(os.listdir(directory_fd), key=lambda s: s.encode("utf-16-be")):
        member = prefix + name
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
        try:
            fd = os.open(name, flags, dir_fd=directory_fd)
        except OSError as error:
            raise ValueError(f"Unsupported artifact member {member}") from error
        try:
            mode = os.fstat(fd).st_mode
            if stat.S_ISDIR(mode):
                walk(fd, member + "/", digest)
            elif stat.S_ISREG(mode):
                content = hashlib.sha256()
                with os.fdopen(fd, "rb", closefd=False) as stream:
                    for chunk in iter(lambda: stream.read(65536), b""):
                        content.update(chunk)
                entry = json.dumps([member, content.hexdigest()], ensure_ascii=False, separators=(",", ":"))
                digest.update(entry.encode("utf-8"))
            else:
                raise ValueError(f"Unsupported artifact member {member}")
        finally:
            os.close(fd)


if __name__ == "__main__":
    digest = hashlib.sha256()
    root = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        walk(root, "", digest)
    finally:
        os.close(root)
    print(digest.hexdigest())
