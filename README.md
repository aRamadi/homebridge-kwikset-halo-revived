# Kwikset/Weiser Halo Revived

[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-kwikset-halo-revived.json&style=for-the-badge&logo=homebridge&logoColor=white)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)

A Homebridge plugin that brings Kwikset and Weiser Halo locks into HomeKit, with real-time updates.
Pull requests are welcome!

## About this fork

This is a fork of [homebridge-kwikset-halo](https://github.com/TreehouseFalcon/homebridge-kwikset-halo) by Juniper Hovey (TreehouseFalcon). I submitted these changes to the original project in [pull request #40](https://github.com/TreehouseFalcon/homebridge-kwikset-halo/pull/40), but it doesn't appear to be active, so I'm publishing them here as a separate plugin.

What's different from the original 0.3.3:

- Locking or unlocking by hand, by keypad or in the Kwikset app shows up in HomeKit within a second or two, using the same live feed as the Kwikset app. Polling every 30 seconds continues as a fallback.
- The Home app no longer gets stuck on "Locking…" when a request fails.
- Network timeouts no longer crash Homebridge, the lock's target state is corrected after a restart, and first sign-in works without a two-factor prompt. These three fixes are by Marc Kagan.
- The Home app shows "Locked" only after the lock reports that it moved, and "No Response" when Kwikset can't be reached.
- The plugin keeps trying when there is no internet at startup, and never removes a lock because of an empty answer from Kwikset.
- Two-factor codes are not written to the log, and the saved login can only be read by Homebridge.

## Weiser locks

Weiser is Kwikset's brand in Canada, and Weiser Halo locks work with this plugin too. Use the email, password and home name from your Weiser app.

If sign-in is refused, sign in to the Kwikset app once with the same email and password, then restart Homebridge.

## Installation

Make sure you have [Homebridge](https://github.com/homebridge/homebridge) installed and running first.
The recommended method to install is using the plugin catalog via the "Plugins" tab on the Homebridge control panel. Simply search for `homebridge-kwikset-halo-revived` and install.

Alternatively, you may install the plugin via CLI:
`npm install -g homebridge-kwikset-halo-revived`

### Coming from homebridge-kwikset-halo

Remove the original plugin, then change `"platform": "homebridge-kwikset-halo"` to `"platform": "KwiksetHaloRevived"` in `config.json`. The other settings and your saved login carry over. Homebridge may add the lock again as a new accessory, so check its room and automations afterwards.

## Config

```json
{
  "platforms": [
    {
      "platform": "KwiksetHaloRevived",
      "email": "name@example.com",
      "password": "PASSWORD_HERE",
      "homeName": "Home Sweet Home",
      "mfaPort": 47279
    }
  ]
}
```

### Required config:

**`email`**: Email for your Kwikset or Weiser app login

**`password`**: Password for your Kwikset or Weiser app login

**`homeName`**: The name of your home (exactly as it appears) in your Kwikset or Weiser app

### Optional config:

**`mfaPort`**: The port of the page for the two-factor code (default `47279`). Only change it if something else uses that port

**`realtimeUpdates`**: Set to `false` to use polling only (default `true`)

## Multi-factor authentication

If your Kwikset account uses two-factor codes, Kwikset sends one to your phone when the plugin signs in for the first time. The Homebridge log then shows a link to a page where you enter it. The page is only open while a code is needed.

## Known caveats

- There is no officially supported API for Kwikset locks, so this can break without notice.
- Right now this plugin only supports the ability to lock and unlock your locks. LED status indicators are not implemented.

## Special thanks

- Juniper Hovey (TreehouseFalcon), who wrote the original plugin, and everyone who contributed to it
- Marc Kagan, for the fixes listed above
- [aiokwikset]: This library made this plugin possible by exposing existing web APIs for Kwikset Halo locks

[aiokwikset]: https://pypi.org/project/aiokwikset/
