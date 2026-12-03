<div align="center">

<img src="assets/cloudweft-banner.png" width="100%" alt="CloudWeft — cross-platform cloud files">

**Your cloud storage, right in your file manager.**

**CloudWeft is an open-source cloud filesystem for Windows, macOS and Linux.** It turns AList-backed storage into files you can access directly in Explorer, Finder and Nautilus, with on-demand reads, local caching and cloud write-back.

[中文](README.md) · [Windows guide](docs/windows.en.md) · [macOS guide](docs/macos.md) · [Linux guide](docs/linux.md)

</div>

## What CloudWeft contributes

AList provides authentication and remote storage access. CloudWeft develops the filesystem and synchronization layer that integrates cloud files into the operating system's native file lifecycle, making remote content usable by local applications without requiring an upfront download of an entire drive.

| Core contribution | CloudWeft implementation |
|---|---|
| Shared cross-platform filesystem protocol | The [Shared Bridge](shared/bridge/) centralizes remote operations, persistent file identities, version preconditions and pre-overwrite snapshots across operating systems. |
| Native operating-system integration | [Windows CFAPI](windows/Plinth.Windows/) implements Explorer placeholders, on-demand transfers and local write-back; [macOS File Provider](macos/Extension/) extends upstream plinth with multi-drive and synchronization support; [Linux FUSE3](linux/) provides CloudWeft's filesystem adapter and Nautilus status and offline actions. |
| On-demand access and offline management | On-demand reads, local caching and write-back. The persistent Linux cache supports per-file offline pinning, safe eviction, ranged reads and recovery after restart. |
| Consistency and data protection | Shared version preconditions, pre-overwrite snapshots, persistent pending-upload state and retries protect local edits when conflicts are detected. |

CloudWeft's primary development contributions are its shared Bridge and native filesystem integrations. AList supplies storage drivers and authentication; plinth provides the upstream macOS foundation; pyfuse3 supplies Linux FUSE bindings; Wusel supplies selected status icons. Their attribution and licenses are retained.

## How it works

<img src="assets/cloudweft-architecture.png" width="100%" alt="CloudWeft cross-platform architecture">

AList provides storage drivers and authentication. All three platforms use the shared Bridge in `shared/bridge` for file identity, cloud operations, version checks and pre-overwrite snapshots. All three platforms support directory browsing, on-demand access and local write-back. The updated version-protection path has been tested in an isolated Linux mount. Live Baidu and Quark mounts have passed upload, overwrite, eviction, re-download, rename and deletion tests; native Windows and macOS regression tests of the latest revision remain outstanding. Direct concurrent edits outside CloudWeft may still race when the underlying provider does not support atomic conditional writes.

## Platform support

| Platform | File manager | Filesystem integration | Documentation |
|---|---|---|---|
| Windows | Explorer | Cloud Files API (CFAPI) | [Windows](docs/windows.en.md) |
| macOS | Finder | Apple File Provider | [macOS](docs/macos.md) |
| Linux | Nautilus | Native FUSE3 + Nautilus extension | [Linux](docs/linux.md) |

## Linux desktop preview

<img src="assets/linux-preview.png" width="100%" alt="Dark-themed illustration of CloudWeft in Nautilus">

<sub>Feature illustration, not an actual Nautilus screenshot.</sub>

The Nautilus extension shows online-only, cached, pinned, pending-upload and conflict states, with pin, unpin and free-space actions. Each AList storage is mounted in its own directory under `~/CloudWeft`.

## Installation

**Windows:** Run `powershell -ExecutionPolicy Bypass -File .\windows\install.ps1` and configure the storage with AList. See the [Windows guide](docs/windows.en.md).

**macOS:** Run `bash scripts/install-macos.sh`. See the [macOS guide](docs/macos.md).

**Ubuntu / GNOME:**

```bash
git clone https://github.com/sdflkjssl/cloudweft.git
cd cloudweft
bash linux/install.sh
```

The Linux installer checks dependencies, configures AList and user-level systemd services, and adds the Nautilus integration. Add a provider at the [local AList administration page](http://127.0.0.1:5244/@manage/storages); the administrator password is stored at `~/.local/share/cloudweft/alist-admin-pass.txt`, readable by the current user only. Services bind to localhost.

## Validation and support

Linux unit tests: `/usr/bin/python3 -m unittest discover -s linux/tests -p 'test_*.py'`. Shared Bridge tests: `node --test shared/bridge/sync-policy.test.js`. Isolated FUSE integration test: `/usr/bin/python3 linux/tests/integration.py`. The integration test starts an independent AList, Bridge and temporary mount without touching production storage. See [GitHub Issues](https://github.com/sdflkjssl/cloudweft/issues).

## License and attribution

CloudWeft is MIT-licensed. The macOS File Provider implementation includes MIT-licensed code from [plinth](https://github.com/ytomasch/plinth). AList, pyfuse3 and Wusel retain their respective licenses; see [third-party notices](docs/third-party-notices.en.md). Windows sync-root identities and macOS File Provider identifiers are preserved for installation compatibility.

## Friendly Links

[LINUX DO](https://linux.do/)
