# ffmpeg goes here

Release builds put ffmpeg in this folder:

- Windows: `ffmpeg.exe`
- Mac: `ffmpeg` (universal: Intel + Apple Silicon)

It must be a build with libx264. ffmpeg with libx264 is licensed under the GNU GPL, version 2 or
later. Each release must ship, next to the binary:

- `ffmpeg-LICENSE.txt`: the GPL text, as shipped with the build
- `ffmpeg-SOURCE.txt`: where the build came from, its version, and a link to its exact source code

They come from the `ps-record-ffmpeg` release named in `ffmpeg-SOURCE.txt` (built by
https://github.com/charles-231147/ps-record-ffmpeg); `tools/build-release.ps1` copies them into each download. The
binaries aren't kept in the repository. Without one here, the plugin uses an ffmpeg on the PATH.
