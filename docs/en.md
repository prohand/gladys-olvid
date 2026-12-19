# Olvid for Gladys Assistant

This integration adds [Olvid](https://olvid.io) as a chat channel in Gladys,
exactly like the Telegram integration: ask your home a question from Olvid,
Gladys answers in the discussion, and your scenes can send you notifications
through the same channel — end-to-end encrypted, with no company directory, on
a **personal ("particulier") Olvid profile**.

## How it works

Olvid has no cloud bot API: there is no equivalent of Telegram's BotFather. An
Olvid bot is made of two halves:

- the **Olvid daemon** (`olvid/bot-daemon`): a complete Olvid client embedding
  the cryptographic engine and holding your profile, exposing a gRPC API;
- the **bot**: this integration. It drives the daemon, relays messages to
  Gladys and sends the answers back.

**Gladys runs the daemon for you**: it is declared in the integration manifest,
so the Gladys supervisor starts it in its own container, on the integration's
private network. No `docker-compose` file to write, no command line to type, no
key to copy around.

No extra third-party service sees your messages: the daemon is an Olvid client,
just like your phone, and its gRPC API is published on no port at all — only the
integration can talk to it.

## 1. Install the integration

The integration requires **Gladys 5.3.0 or later**.

Install the Olvid integration from the Gladys store. The install screen tells
you what it runs besides itself (`olvid/bot-daemon`, its memory limit, and the
fact that no port is published): that is the contract you accept.

On the first run, with nothing to fill in, the integration:

1. generates the admin key of the daemon (you never see nor type it) and starts
   the daemon container;
2. creates a personal Olvid profile, since the daemon is empty;
3. mints its own client key, scoped to that profile (the admin key is only used
   for that);
4. enables automatic acceptance of incoming invitations;
5. sets a message retention policy: the daemon deletes the messages older than
   30 days (**Message retention** field, 0 keeps everything).

Starting the daemon takes a few tens of seconds the first time (image download
included): the integration status goes from "Starting the Olvid daemon…" to
connected on its own. Click **Test the connection** to check it: Gladys answers
with the daemon version and the profile name.

You can then adjust, if you want to:

| Field             | Value                                                |
| ----------------- | ---------------------------------------------------- |
| First / last name | the name shown to your contacts ("Gladys Assistant") |

A change of the name is applied to the Olvid profile right away: your contacts
see the new one.

To give Gladys a **profile photo**, use the **Set the profile photo** button:
paste the address (`https://…`) of a JPEG or PNG image of 5 MB at most. Gladys
downloads it and sets it on its Olvid profile. Leave the address empty to remove
the photo.

With the daemon Gladys manages, the profile gets the **Gladys logo** as its
photo on the first start, when it has none yet. Only once: a photo you remove
does not come back. Your own daemon is never touched.

The last section of the page, **My own daemon only**, stays empty when Gladys
manages the daemon.

> Your **Olvid identity** (profile, contacts, messages) lives in the volume of
> the daemon container, managed by Gladys along with the integration data.
> Uninstalling the integration destroys that profile: your contacts will have to
> invite you again. Keep that in mind before uninstalling, and back your Gladys
> data up as usual.

## 2. Add Gladys to your Olvid contacts

This is the regular Olvid journey for an individual: an invitation, then a
4-digit code exchanged between the two devices. Olvid never automates that
step — it is what proves you are really talking to your own home.

1. click **Show the invitation link**: Gladys displays an
   `https://invitation.olvid.io/…` link;
2. open that link on the phone where Olvid is installed and send the
   invitation;
3. Gladys accepts it automatically (if you turned that option off, click
   **Accept pending invitations**). Your app then shows a 4-digit code and
   waits for another one;
4. in Gladys, click **Invitations in progress**: the code to type into Olvid is
   displayed there. Copy it into the app;
5. type the code displayed by Olvid into the **Validate an invitation** action
   of Gladys.

Once the exchange completes, "Gladys Assistant" appears in your Olvid contacts.

## 3. Link your Olvid account to your Gladys user

Being a contact is not enough: Gladys has to know **which user** is speaking,
since an incoming message drives the home with that user's rights.

1. in Gladys, on the Olvid integration page, click **Link my account**: a short
   code is displayed (valid for 15 minutes);
2. send that code to Gladys in the Olvid discussion;
3. Gladys answers "Account linked to …". You are done.

Until a contact is linked, Gladys forwards nothing to its brain: it simply
answers with the instructions. An unlinked contact gets **5 messages per 15
minutes**: after a fifth message without a valid code, Gladys says so, then
ignores that discussion (no linking attempt, no answer) until the 15 minutes are
over — anybody holding the invitation link cannot try codes in a loop. You can
revoke a link at any time from the same page.

The **List the contacts** button shows every Olvid contact of Gladys and the
Gladys user it is linked to (or "not linked"). It also flags a link left behind
for a contact that no longer exists in Olvid: revoke it.

### Administrator-controlled mode

To decide yourself who can talk to Gladys:

1. turn off **Accept invitations automatically**: nobody becomes a contact
   without your approval;
2. turn on **Ignore unlinked contacts**: Gladys answers nothing until a contact
   is linked (no instructions, no error);
3. when someone invites Gladys, click **Accept pending invitations**, then
   exchange the 4-digit code;
4. tell them to click **Link my account** in Gladys and send the code they get:
   that is the only step on their side, once.

The linking code is still needed: it is what proves the Gladys user agrees that
an Olvid contact speaks on their behalf.

## Usage

- ask in plain language: "what is the temperature in the living room?", "turn
  on the office light";
- scenes that send a message can pick the Olvid channel;
- images sent by Gladys (a camera snapshot) arrive as an attachment;
- long answers are split into several messages;
- old messages are deleted by the daemon after the delay of the **Message
  retention** field (30 days by default), for privacy and disk space.

**Group** discussions are deliberately ignored: an incoming message speaks with
the authority of the linked user, which only makes sense one-to-one.
Gladys can still **post** in a group (see below).

## Commands for scenes

A message starting with **`!`** does not go to the assistant: it is a
**command** that starts your scenes.

1. create a scene with the **Olvid command received** trigger (Integrations
   category);
2. in the **Command** field, type the expected word, without the `!` and in
   lowercase: `garage`;
3. in Olvid, send `!garage open`. Gladys answers "Command “garage” sent to your
   scenes.".

Good to know:

- the word is lowercased: `!Garage` and `!garage` are the same command;
- an empty **Command** field accepts every command;
- the scene can read these values: the command, the **text after the command**
  (`open`), the name of the Olvid contact, the first name and the selector of
  the Gladys user;
- only **linked accounts** can send commands. The link is checked with Gladys
  at every command: a revoked link cuts the access right away;
- a command received **more than 5 minutes** before being processed (Gladys or
  the integration were stopped) is not run: opening the garage an hour late
  would be worse than doing nothing. Gladys tells you so;
- the **Prefix of the scene commands** field lets you pick `!`, `/` or `#`, or
  turn the commands off ("No commands"): every message then goes to the
  assistant.

### Help: `!help`

Send `!help`: Gladys explains how commands work and lists the ones of the
**Commands shown by “!help”** field. Gladys cannot read your scenes: type your
commands there yourself, separated by commas, for example
`garage open, garage close, alarm on`. The prefix is added for you.

- only linked accounts get the help;
- `help`, `aide`, `hilfe` and `ayuda` show the help. A scene waiting for one of
  these words still runs, without an extra message.

No need to retype everything: test your commands from Olvid, then click
**Recent commands** in the Configuration screen. Gladys lists the commands sent
to the scenes since the integration started, and gives the value of the field
ready to paste: the current list plus the new ones. Remove the typos before
pasting it: Gladys cannot tell whether a scene answered, so it cannot sort them
out for you.

## Posting in a discussion or a group

The **Send to an Olvid discussion** scene action posts a message in any
discussion of Gladys: an Olvid contact (even one without a Gladys account) or a
**group** (family, announcements…).

1. for a group, first turn on **Join Olvid groups** in the configuration, then
   invite Gladys into the group from your app. With automatic acceptance turned
   off, click **Accept pending invitations**;
2. click **List the discussions**: each discussion has a 16-character **code**,
   for example `Family (group) — code: 3f9a2c1b7d4e8a01`;
3. in the scene, add the **Send to an Olvid discussion** action, paste the code
   and write the message (scene variables are accepted).

Good to know:

- the code does not change when the daemon is restored from a backup. A code is
  used rather than the group name, because anybody can create a "Family" group;
- Gladys **does not listen** to groups: no question to the assistant, no
  command. The messages written in a group are ignored;
- in a read-only group, only the administrators write: make Gladys an
  administrator, otherwise the list shows "read-only" and the action fails;
- when the daemon is down, the message waits up to 5 minutes, like the other
  notifications.

## Using your own daemon (advanced)

If you **already** run an Olvid daemon — because you use it for other bots, or
because you want to control its version and its backups — switch the **Olvid
daemon** field to "My own daemon", then fill in the last section of the page,
**My own daemon only**:

1. **Olvid daemon URL**: `http://olvid-daemon:50051` (the gRPC address of your
   daemon).
2. Then **one** of these two keys:
   - **Client key** (simplest): the client key of an Olvid profile you created
     on your daemon (for instance with its CLI). Gladys then only reaches that
     profile, and nothing else is needed: leave the admin key and the profile
     number empty.
   - **Admin client key**: the value of `OLVID_ADMIN_CLIENT_KEY_GLADYS`. Gladys
     picks a profile with it (the **Profile number**: `0` takes the first one,
     or creates one when the daemon is empty) and makes its own client key.

When both keys are filled in, the client key is used.

On your own daemon, the name of an existing profile is kept: Gladys only renames
it when you change the first or last name in the form.

Gladys then stops the daemon it managed, so two Olvid clients never run in
parallel. The daemon must be reachable from the integration container: share a
Docker network (the container is then reachable by its name), or publish port
50051 and use the host IP address.

A minimal `docker-compose.yml` for that case:

```yaml
services:
  olvid-daemon:
    image: olvid/bot-daemon:2.0.1
    container_name: olvid-daemon
    restart: unless-stopped
    environment:
      # A long random value (openssl rand -hex 32): this is the key you paste
      # into Gladys. It grants full control over the daemon.
      - OLVID_ADMIN_CLIENT_KEY_GLADYS=replace-me-with-a-random-value
    volumes:
      - ./daemon-data:/daemon/data
```

> In that mode the Olvid identity lives in your `./daemon-data` folder: backing
> it up is up to you.

## Troubleshooting

| Symptom                                                                 | Likely cause                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Logs: `Gladys does not answer on 172.30.0.1:…` (or `connect ETIMEDOUT`) | A firewall on the Gladys host drops the traffic from the integrations' Docker network (`172.30.0.0/24`) to Gladys. Allow it to the port shown in the log, for example `sudo ufw allow from 172.30.0.0/24 to any port 8080 proto tcp`.                                                              |
| "Starting the Olvid daemon…" that stays                                 | The image download is still running, or it failed: check the integration logs.                                                                                                                                                                                                                     |
| "The Olvid daemon container stopped"                                    | The daemon exited at startup: its own logs, in Gladys, give the reason.                                                                                                                                                                                                                            |
| "The Olvid daemon lost the profile of Gladys…"                          | The daemon started with an empty data folder: the previous Olvid identity is gone and a new one was created. Your contacts must invite Gladys again. Usual cause: the daemon data folder was not kept when its container was recreated (see the next row).                                         |
| "The Olvid daemon data is not stored in the integration folder…"        | The `/daemon/data` volume of the daemon is not mounted from the integration data, so the Olvid identity dies with the container. Update Gladys, then reinstall the integration.                                                                                                                    |
| "Olvid daemon unreachable"                                              | The daemon has not finished starting (the integration retries on its own). With your own daemon: URL or Docker network.                                                                                                                                                                            |
| `unauthenticated` on the connection test                                | With your own daemon: the client key (or the admin key) is wrong, or belongs to another daemon.                                                                                                                                                                                                    |
| The invitation stays stuck                                              | The 4-digit code was not exchanged both ways (the "Invitations" and "Validate" actions).                                                                                                                                                                                                           |
| "Your Olvid account is not linked yet"                                  | The linking code was never sent, or it expired (15 minutes).                                                                                                                                                                                                                                       |
| Nothing arrives after a restart                                         | Messages received while offline are replayed on startup; check the integration logs.                                                                                                                                                                                                               |
| A scene notification never arrived                                      | It was sent while the daemon was down and waited more than 5 minutes, or more than 20 messages piled up: the integration logs say so.                                                                                                                                                              |
| "Connection to the Olvid daemon lost" now and then                      | The daemon container stopped — most often because Gladys itself restarted. The integration notices at once, starts it back up when needed and reconnects within seconds; a daemon that is already running is never restarted. Why a one-off stop happened is in the `olvid-daemon` container logs. |

The integration logs (`LOG_LEVEL=debug` for details) show every step: profile
provisioning, invitations, incoming messages.
