"""Zips a folder's contents for a release download.

    python make-zip.py <folder> <out.zip> [executable name ...]

Paths use forward slashes, and files with one of the given names are marked executable (Unix
mode 755), so ffmpeg and Uninstall.command still run after the Mac's Archive Utility unzips them.
PowerShell 5's Compress-Archive can do neither.
"""
import os
import sys
import zipfile


def main():
    folder, out = sys.argv[1], sys.argv[2]
    executables = set(sys.argv[3:])
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for root, dirs, files in os.walk(folder):
            dirs.sort()
            for name in sorted(files):
                full = os.path.join(root, name)
                entry = zipfile.ZipInfo.from_file(full, os.path.relpath(full, folder).replace(os.sep, "/"))
                mode = 0o755 if name in executables else 0o644
                entry.external_attr = (0o100000 | mode) << 16
                entry.create_system = 3  # Unix, so the mode is read
                entry.compress_type = zipfile.ZIP_DEFLATED
                with open(full, "rb") as source:
                    archive.writestr(entry, source.read(), compresslevel=9)


if __name__ == "__main__":
    main()
