# Upstream AnantPlay patches 07–08 (v5.3, apply instructions)

These two patches are for **https://github.com/AnantPlay/android** (verified against
v2.30.1, commit `da76dcc`). They are NOT needed for the bridge Worker itself —
apply them to an AnantPlay fork/build when the owner wants the app-side half of
the Sinhala subtitle fix. Patch 07 pairs with bridge v5.3.0; patch 08 is
independent (emulator support).

## 07-subtitle-fallback.patch — the player's subtitle fallback

**Why:** AnantPlay's auto-subtitle path picks the FIRST file of the listing
(`found.get(0)` — Subs.search puts the addon's entries first), retries an
HTTP-202 "still translating" file exactly twice (+10 s / +25 s), and treats ANY
IOException (the bridge's 502 for a broken upstream file, a 404, a timeout) as
the end: "subtitles failed", with a working file sitting right below it in the
same list. Live-proven on the owner's device 2026-12-09 (Shawshank: a dead
dl.opensubtitles.org entry first, a working TheSubtitleDB file second).

**What it does** (all inside `PlayerActivity.java`, no new resources, no new
permissions):

- the auto-pick now walks the found list in order: if a file fails to download
  or stays 202 past the two retries, the NEXT file in the same language is
  tried automatically;
- a file that failed is never remembered as the pick (`Subs.remember(k, null)`
  on failure), so the next playback resolves fresh;
- one clear "subtitles failed" message only when every file failed;
- a manual pick from the Subtitles sheet behaves exactly as before.

The bridge's v5.3 listing orders its entries so the first one already works
(validated downloads first), which makes this patch the second layer of
defense: even if a file breaks BETWEEN listing and download, playback still
gets subtitles.

**Apply:**

```sh
git clone https://github.com/AnantPlay/android
cd android
git checkout da76dcc          # or the tag v2.30.1
git apply 07-subtitle-fallback.patch
# (verify: git apply --check 07-subtitle-fallback.patch)
# then build the app normally (build.sh / gradle), install, and:
#   Settings → Player → Subtitle addon → https://anantplay-si-subs-bridge.techworldlk.workers.dev/manifest.json
#   Auto subtitles → Sinhala
```

**Verify on a device/emulator:** open a movie whose listing has several Sinhala
entries where the first is broken (before the bridge v5.3 deploy this is any
OpenSubtitles-first title, e.g. tt0111161): subtitles still come on (the toast
does not say "subtitles failed"), and the subtitle panel shows which file
loaded. This was NOT verifiable in the fix environment (no emulator/SDK) —
marked UNVERIFIED there; the patch applies cleanly and the diff is brace-
balanced, but the owner must build and run it.

## 08-warp-x86-64.patch — the warp helper for x86_64 emulators

**Why:** the official APK ships `libwarp.so` only for `arm64-v8a` and
`armeabi-v7a` (warp/build.sh builds exactly those two). An Android 13 x86_64
emulator refuses to run it ("libwarp.so … not found for ABI x86_64"), so the
owner cannot test the app — including the subtitle addon — on the emulator.

**What it does:** adds ONE build line to `warp/build.sh`, the same pattern as
the ARM lines:

```sh
build x86_64 amd64 x86_64-linux-android26
```

The ARM builds are untouched (the line is additive). After building, the APK's
`lib/x86_64/libwarp.so` exists and Android Studio's x86_64 emulator images
install it.

**Apply & verify:**

```sh
git clone https://github.com/AnantPlay/android
cd android
git apply 08-warp-x86-64.patch
# build the warp helper + the app (needs Go AND an Android NDK):
#   ANDROID_HOME=… ANDROID_NDK_HOME=… warp/build.sh   (writes ../jni/<abi>/libwarp.so)
# then the normal app build, and verify the APK native code:
unzip -l app.apk | grep libwarp.so
#   → must list lib/arm64-v8a/libwarp.so, lib/armeabi-v7a/libwarp.so AND lib/x86_64/libwarp.so
```

**Build note:** this environment has no Android NDK/SDK/Go toolchain, so the
actual APK build is marked UNVERIFIED in the evidence pack; the patch line is
the same `build()` invocation pattern as the two ARM lines and applies cleanly
(`git apply --check` passes on v2.30.1).
