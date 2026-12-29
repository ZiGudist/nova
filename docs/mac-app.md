# The Mac app

Part of [How Nova works](how-it-works.md). Updates and rollback are in [Updating Nova](updating.md).

```bash
mac/build.sh --install    # builds, signs and copies Nova.app to ~/Applications
```

Nova.app shows the control center in a window and Nova's state in the menu bar (mood, what needs you, jobs in flight, account usage). The dock badge counts approvals, and notifications cover approvals, finished or failed jobs and Nova's messages; quiet hours hold everything except approvals. The app starts Nova if it isn't already running, restarts it if it crashes, and uses a Nova that was started from a terminal as it is. Quitting stops a Nova the app started; if Nova is still working, it asks whether to keep it running.

The app is not self-contained. It starts the release `~/.nova/releases/current` names (`mac/Sources/NovaReleases`), and tells Nova so (`NOVA_APP_RELEASES`), which Update and Roll back need; before the first release, it starts the folder `build.sh` wrote into its Info.plist with the Node it found. A `novaRoot` default overrides both, and then Update and Roll back are off. It reads the port from the live config, `~/.nova/nova.config.json` once that is there. Its menu has Roll back Nova to any kept release, even while Nova is down, and it goes back by itself from a fresh release that keeps stopping. Update doesn't rebuild the app: when an update changed `mac/`, Nova says so, and you run `~/.nova/releases/current/mac/build.sh --install` (or `mac/build.sh --install` in your checkout after a pull). It signs with the Apple Development identity whose SHA-1 hash `NOVA_SIGN_IDENTITY` names (a hash, since two certificates can share a name; `security find-identity -v -p codesigning` lists them). Without it the app is signed ad hoc: it runs, but macOS may ask again for permissions such as the microphone after each rebuild.

Its icon, and the sphere in its menu bar panel and start screen, are Nova's sphere from Home, as are the phone's Home Screen icons, the favicon and the mark beside Nova's name: `swift mac/tools/make-icon.swift` draws them all from `web/nova-sphere.js` in WebKit, at rest and in the dark theme, and writes `mac/AppIcon.png`, `mac/Sphere.png`, `web/phone/icon-180.png`, `web/phone/icon-512.png` and `web/nova-mark.png`. They are committed, so `build.sh` only packs them; run the tool again after changing how the sphere looks. The menu bar keeps a small template of the sphere, so it follows the bar's colours.

Agents don't sign with that identity: its key is in the login keychain, which a walled role's sandbox can't read and a free role's card tells it never to touch. They check Swift changes with `swift build` and `swift test` in `mac/` (with `--disable-sandbox` when they already run inside a sandbox), or `NOVA_SIGN_IDENTITY=- mac/build.sh` (an ad-hoc signature); signing with your identity and installing stay yours.
