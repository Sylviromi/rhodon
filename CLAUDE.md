# Rhodon

## Shipping a new version

- **Desktop:** push `main` to GitHub. Installed apps compare their build commit with `origin/main` and offer the update in the title bar and in Settings → Updates (which runs `git pull` + `scripts/install.sh`). To update this machine directly: `scripts/install.sh`.
- **Phone:** commit, then run `scripts/release-android.sh`. It builds the signed APK and uploads it with `latest.json` to the sync server, and phones show the update in Settings → Updates. Phones read that server, not GitHub, so pushing alone does not reach them. The signing key is `~/.config/rhodon/android-release.jks`; phones reject APKs signed with anything else.
- **Sync server** (only when `crates/server` or `crates/proto` change): the VPS runs Ubuntu 24.04 and has no Rust, so build in a container: `docker run --rm -v "$PWD":/src -w /src -e CARGO_TARGET_DIR=/src/target/docker -v $HOME/.cargo/registry:/usr/local/cargo/registry rust:1-bookworm cargo build --release -p rhodon-server`. Then over `ssh rivy-heart` (root; `rivy-agent` has no sudo): stop `rhodon-server`, back up `/var/lib/private/rhodon/server.db` and `/usr/local/bin/rhodon-server`, swap the binary in and start the service again. The unit matches `deploy/rhodon-server.service`.
