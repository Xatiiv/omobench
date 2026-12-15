"""Home paths in evidence, shared by capture, upload and the registry validator."""

from __future__ import annotations

import gzip
import re
import zlib
from typing import BinaryIO

# Look for the entire mounted-drive prefix. A boundary before /Users alone
# misses /mnt/c/Users because the drive letter immediately precedes the slash.
# Match single or JSON-escaped Windows separators. Permit spaces within a
# component, stopping at separators, quotes and other field delimiters.
_HOME_ROOT = re.compile(
    r"(?<![\w.\-])(?:/mnt/[a-z]/users/|/users/|/home/|[a-z]:[\\/]{1,2}users[\\/]{1,2})"
    r"(?=[^\\/\s\"<>])", re.I)
# Prefer a whole component before the next separator (including a
# console wrap inside the name). Keep adjacent log fields intact when
# a home path appears on its own, e.g. "/home/name, requests=50".
_HOME_PATH = re.compile(
    _HOME_ROOT.pattern +
    r"""(?:[^\\/\r\n\t"<>:|=]+(?:\r?\n[ \t]*[^\\/\r\n\t"<>:|=]+)?(?=[\\/"]|$)"""
    r"""|[^\\/\s"':,;)\]<>|=]+)""", re.I)
_LIMIT = 64 * 1024 * 1024


def redact_profiles(text: str) -> str:
    """Replace the root and account together. Leave subsequent paths readable."""
    # Keep the trailing separator, including both backslashes in JSON.
    return _HOME_PATH.sub("<HOME>", text)


def contains_profile(text: str) -> bool:
    # Scan for the prefix independently of how far redaction consumed.
    # A JSON writer may also escape forward slashes.
    if "\\/" in text:
        text = text.replace("\\/", "/")
    if _HOME_ROOT.search(text):
        return True
    if "\n" in text:
        # GuideLLM may wrap in the middle of the prefix itself.
        return bool(_HOME_ROOT.search(re.sub(r"\r?\n[ \t]*", "", text)))
    return False


def scan_stream(source: BinaryIO, *, compressed: bool = False) -> str | None:
    """Fail closed on unreadable or oversized evidence. Never echo a match."""
    try:
        if compressed:
            with gzip.GzipFile(fileobj=source, mode="rb") as report:
                raw = report.read(_LIMIT + 1)
        else:
            raw = source.read(_LIMIT + 1)
        if len(raw) > _LIMIT:
            return "exceeds the 64 MiB privacy scan limit after decompression"
        if contains_profile(raw.decode("utf-8")):
            return "contains a home directory. Redact a copy and review it before uploading."
    except (OSError, EOFError, UnicodeError, zlib.error):
        return "could not be read for the privacy check"
    return None
