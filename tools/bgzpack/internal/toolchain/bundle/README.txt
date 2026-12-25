Place optional bundled ffmpeg/ffprobe/cwebp binaries here, one directory per platform:

  bundle/darwin_amd64/ffmpeg
  bundle/darwin_arm64/ffmpeg
  bundle/windows_amd64/ffmpeg.exe
  bundle/linux_amd64/ffmpeg

Binaries placed here are embedded into the bgzpack binary at build time
(see internal/toolchain/toolchain.go, `//go:embed bundle/*`).
This file only exists so `go:embed` always has a match.
