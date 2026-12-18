# Council Voice Bot

Tracks voice time and invites, manages tribe rosters, runs a rotation queue, moves inactive people to AFK, and tidies tribe logs.

## What it does

| Feature | How |
|---|---|
| Call time + join date | Automatic. `/time [user]` shows both. |
| `/leaderboard` | Top 10 by total call time. |
| Invite tracker | Automatic. Welcome message in the welcome channel says who invited the new member. |
| `/track [user]` | **Council role only.** Who invited a member, which invite code, and when. No user = list of everyone. |
| `/tribes` | Main Tribe, PvP Tribe, 2nd PvP Tribe, 6 slots each, `?` for empty. Council uses the buttons to pick members from a list of everyone in the server. |
| `#rotation` | Bot-created channel with Main / PvP / Leave buttons. List is ordered first to last. Anyone not in a tribe call for 5 minutes (or moved to AFK) loses their spot. |
| AFK | Bot creates **💤 AFK** (anyone can join). Members muted/deafened for 30 minutes are moved there. |
| `#bot-commands` | Bot-created channel listing every command. |
| `#tribe-logs-clean` | Bot-created. Every message in your raw tribe-logs channel is copied here as a colour-coded embed with ARK colour tags stripped. |

## Discord Developer Portal setup (one time)

1. **Reset your token** (the old one was shared in chat).
2. Bot tab → enable **Server Members Intent** and **Message Content Intent**.
3. Invite the bot using this link (Administrator is simplest; it needs Manage Channels, Move Members, Manage Server, Send Messages):
   `https://discord.com/oauth2/authorize?client_id=1583403790340726796&scope=bot%20applications.commands&permissions=8`
4. In Server Settings → Roles, drag the bot's role **above** the members it needs to move.

## Deploy: GitHub → Railway

1. Create a new GitHub repo and upload all of these files (the `.gitignore` keeps your token out).
2. Railway → **New Project → Deploy from GitHub repo** → pick the repo.
3. **Variables** tab: add `DISCORD_TOKEN` (your NEW token). `CLIENT_ID` and `GUILD_ID` already default to your IDs.
4. Add a **Volume** to the service, mount path `/data`, then add variable `DATA_DIR=/data`. Without this, call times and rosters reset on every redeploy.
5. Deploy. Railway runs `npm start` automatically and keeps it online.

## Notes

- Discord bots can't hear who is talking in several channels at once, so "didn't speak" is approximated as **muted or deafened** for 30 minutes (`AFK_MINUTES`).
- Call time is counted once a minute for everyone in any voice channel, including AFK.
- Only members who joined after the bot was added have an invite recorded; everyone else shows as unknown.
- If your ARK log lines look odd in `#tribe-logs-clean`, send a sample and the keyword rules in `src/index.js` (`LOG_RULES`) are easy to tune.
