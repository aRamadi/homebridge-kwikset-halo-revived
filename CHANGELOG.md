# Changelog

## 1.1.1

- The plugin is now shown as "Kwikset/Weiser Halo Revived". Settings and locks stay the same.
- Explained that Weiser Halo locks work too.

## 1.1.0

- Two-factor codes are no longer written to the log. The saved login file can only be read by the user Homebridge runs as.
- A wrong two-factor code, a port that is in use or a failed token renewal no longer crash Homebridge.
- The Home app shows the lock as locked or unlocked only after the lock reports it. A command that fails is shown as an error.
- The lock shows "No Response" when Kwikset can't be reached for two minutes.
- The plugin keeps trying when there is no internet at startup.
- A lock is no longer removed when Kwikset sends an empty list.
- Settings: added a name, and `mfaPort` is now optional.
- Removed packages with known security problems. The plugin now needs 23 packages and Node.js 18 or newer.

## 1.0.0

- First version under the new name.
