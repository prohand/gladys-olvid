# Changelog

All notable changes to this integration are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/), bumped by the Release workflow.

## [Unreleased]

## [1.9.1] - 2026-12-22

- Maintenance release, no functional change.

## [1.9.0] - 2026-12-19

- New **Recent commands** button: the commands sent to the scenes since the integration started, with how many times each, and the value of the **Commands shown by “!help”** field ready to paste (the current list plus the new ones). The list is not filled automatically: Gladys cannot tell a real command from a typo, since it does not say whether a scene answered.

## [1.8.0] - 2026-12-19

- New **help command** (`!help`, `!aide`, `!hilfe`, `!ayuda`): a linked account gets how commands work and the list typed in the new **Commands shown by “!help”** field (Gladys cannot read the scenes, so the list is typed by hand). A scene waiting for one of these words still runs.
- The profile of the daemon Gladys manages gets the **Gladys logo** as its photo, once, when it has none. A photo removed afterwards does not come back; someone's own daemon is never touched.

## [1.7.0] - 2026-12-04

- Maintenance release, no functional change.

## [1.6.2] - 2026-12-04

- Maintenance release, no functional change.

## [1.6.1] - 2026-12-04

- **Set the profile photo** now checks that the Olvid daemon really kept the photo, and shows an error instead of "Photo updated" when it did not ([#38](https://github.com/prohand/gladys-olvid/issues/38)).

## [1.6.0] - 2026-12-04

- New **List the contacts** button ([#36](https://github.com/prohand/gladys-olvid/issues/36)): every Olvid contact of Gladys and the Gladys user it is linked to, plus the links left behind for a contact deleted from Olvid.
- New **Ignore unlinked contacts** setting (off by default): Gladys answers nothing to a contact not linked to a Gladys user; the linking code still works. With automatic acceptance turned off, the administrator decides who can talk to Gladys (see "Administrator-controlled mode" in the documentation).
- New **Send to an Olvid discussion** scene action ([#37](https://github.com/prohand/gladys-olvid/issues/37)): a scene can post in any Olvid discussion of Gladys, a contact without a Gladys account or a group (family, announcements…). The discussion is chosen by a code given by the new **List the discussions** button, which stays valid after a daemon backup restore.
- New **Join Olvid groups** setting (off by default): Gladys accepts the group invitations, automatically or with the **Accept pending invitations** button. A group is send-only: the messages written there are still ignored.
- New **Olvid command received** scene trigger ([#35](https://github.com/prohand/gladys-olvid/issues/35)): a message starting with `!`, such as `!garage open`, starts the scenes waiting for the command `garage` instead of going to the assistant; the scene can read the text after the command (`open`), the Olvid contact and the Gladys user. Only linked accounts can send commands, and a command received more than 5 minutes late (Gladys was unavailable) is not run. The prefix (`!`, `/`, `#`, or no commands) is chosen in the new **Prefix of the scene commands** field.

## [1.5.0] - 2026-12-03

- New **Set the profile photo** button: give the address of a JPEG or PNG image, Gladys sets it as the photo of its Olvid profile (empty address: the photo is removed).
- The first and last name of the form are now applied to the Olvid profile when they change, not only when the profile is created. On the managed daemon, the profile follows the form at every connection; on your own daemon, an existing profile keeps its name until you change it in the form.
- Configuration screen: the fields only used with your own daemon (daemon URL, admin client key, profile number) are grouped in a last section, **My own daemon only**, so they no longer get in the way when Gladys manages the daemon.

## [1.4.5] - 2026-11-30

- When Gladys cannot be reached, the integration now tests the path itself and says why in its logs: a firewall on the Gladys host dropping the traffic of the integrations' Docker network (with the rule to add), or Gladys not listening. The documentation has the matching troubleshooting entry.

## [1.4.4] - 2026-11-30

- New cover with the official Olvid logo, provided by the Olvid team.

## [1.4.3] - 2026-11-16

- Maintenance release, no functional change.

## [1.4.2] - 2026-11-16

- Update `@gladysassistant/integration-sdk` to 0.16.1 (security update).

## [1.4.1] - 2026-11-16

- Maintenance release, no functional change.

## [1.4.0] - 2026-10-25

### Added

- Search keywords for the Gladys catalog (encrypted messaging, chatbot, privacy…).

### Changed

- Gladys 5.3.0 or later is now required (the catalog keywords need it).
- `@gladysassistant/integration-sdk` updated to 0.16.0.

## [1.3.1] - 2026-10-23

- Maintenance release, no functional change.

## [1.3.0] - 2026-10-13

### Added

- German and Spanish translations (configuration screen, messages, documentation).

## [1.2.2] - 2026-10-12

### Changed

- `@gladysassistant/integration-sdk` updated to 0.15.0.

## [1.2.1] - 2026-10-08

### Fixed

- Every call to the Olvid daemon is now bounded (15 s, 60 s for an image): a daemon that
  disappears without closing the connection no longer leaves the session believed alive, a
  notification stuck on its send, or a connection attempt that never retries.
- A reconnection to Gladys no longer restarts a healthy Olvid session; it is only restarted
  when it is down or its daemon settings changed.
- The admin client and the client checking the stored key are stopped once used, instead of
  piling up at every reconnection.
- A contact Olvid does not know refreshes the contact list at most once a minute, instead of
  on every notification addressed to it.

### Security

- An unlinked contact may send 5 messages per 15 minutes; past that, its discussion is ignored
  (no linking attempt, no answer) until the window ends, so linking codes cannot be tried in a
  loop.
- Olvid contact ids are shortened in the logs of outgoing messages too.

### Changed

- Node.js 22 or later is required (`engines`); CI tests Node 22 and 24 and builds the image on
  pull requests.
- The image no longer ships `tsx` and `esbuild` (~12 MB), listed by `@olvid/bot-node` but never
  loaded at runtime.

## [1.2.0] - 2026-10-07

- Maintenance release, no functional change.

## [1.1.0] - 2026-10-06

### Added

- `SECURITY.md`: how to report a vulnerability.
- `CHANGELOG.md`, rebuilt from the release history.
- `CLAUDE.md`: guide for contributors and coding agents (commands, architecture, invariants).

### Changed

- Development dependencies updated to their latest versions (ESLint 10.12, Prettier 3.9.9, globals 17.13).
- Integration SDK upgraded from 0.12 to 0.14, @bufbuild/protobuf to 2.16.

## [1.0.6] - 2026-09-29

### Fixed

- Session races, profile change, emoji split

## [1.0.5] - 2026-09-29

### Added

- Cloud transport tag and Olvid message retention policy

## [1.0.4] - 2026-09-02

### Added

- Keep the messages sent while the daemon is down

### Fixed

- Notice a stopped client at once and restart a down daemon
- Never restart a daemon container that is already running

## [1.0.3] - 2026-08-15

### Fixed

- Drop the assistants category from the store manifest

## [1.0.2] - 2026-08-15

### Changed

- Upgrade SDK to 0.12.0 and declare store catalog categories (Gladys 4.86)

## [1.0.1] - 2026-08-14

First public release.

### Added

- Olvid communication integration for Gladys Assistant
- Let Gladys run the Olvid daemon itself

### Fixed

- Keep the managed daemon settings across a configuration update
- Report the state of the daemon container, and give the JVM what it needs
- Create the daemon volumes writable before starting the container
- Give the daemon a temporary folder it is allowed to execute from

[Unreleased]: https://github.com/prohand/gladys-olvid/compare/v1.9.1...HEAD
[1.9.1]: https://github.com/prohand/gladys-olvid/compare/v1.9.0...v1.9.1
[1.9.0]: https://github.com/prohand/gladys-olvid/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/prohand/gladys-olvid/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/prohand/gladys-olvid/compare/v1.6.2...v1.7.0
[1.6.2]: https://github.com/prohand/gladys-olvid/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/prohand/gladys-olvid/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/prohand/gladys-olvid/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/prohand/gladys-olvid/compare/v1.4.5...v1.5.0
[1.4.5]: https://github.com/prohand/gladys-olvid/compare/v1.4.4...v1.4.5
[1.4.4]: https://github.com/prohand/gladys-olvid/compare/v1.4.3...v1.4.4
[1.4.3]: https://github.com/prohand/gladys-olvid/compare/v1.4.2...v1.4.3
[1.4.2]: https://github.com/prohand/gladys-olvid/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/prohand/gladys-olvid/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/prohand/gladys-olvid/compare/v1.3.1...v1.4.0
[1.3.1]: https://github.com/prohand/gladys-olvid/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/prohand/gladys-olvid/compare/v1.2.2...v1.3.0
[1.2.2]: https://github.com/prohand/gladys-olvid/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/prohand/gladys-olvid/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/prohand/gladys-olvid/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/prohand/gladys-olvid/compare/v1.0.6...v1.1.0
[1.0.6]: https://github.com/prohand/gladys-olvid/compare/v1.0.5...v1.0.6
[1.0.5]: https://github.com/prohand/gladys-olvid/compare/v1.0.4...v1.0.5
[1.0.4]: https://github.com/prohand/gladys-olvid/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/prohand/gladys-olvid/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/prohand/gladys-olvid/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/prohand/gladys-olvid/releases/tag/v1.0.1
