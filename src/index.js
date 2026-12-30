const {
  Client, GatewayIntentBits, Events, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  UserSelectMenuBuilder, ChannelType, PermissionFlagsBits, SlashCommandBuilder, REST, Routes,
} = require('discord.js');
const { db, save, saveNow } = require('./store');

// ───────────────────────── Config ─────────────────────────
const CFG = {
  token: process.env.DISCORD_TOKEN,
  clientId: process.env.CLIENT_ID || '1583403790340726796',
  guildId: process.env.GUILD_ID || '1581765875315376202',
  councilRole: '1583231074756984833',
  welcomeChannel: '1581765876007440396',
  tribeLogsChannel: '1581781924001611826',
  tribeVcs: {
    main: '1581781753817731233',   // slot fillers also wait in this call
  },
  afkMs: (Number(process.env.AFK_MINUTES) || 30) * 60_000,
  slotMs: (Number(process.env.SLOT_MINUTES) || 5) * 60_000,
  hofRoleName: process.env.HOF_ROLE_NAME || 'HoF',
  hofWinners: Number(process.env.HOF_WINNERS) || 3,
};
// 4-man Mesa. Order here = order on the roster.
const TRIBES = {
  main:    { label: 'Main Tribe', emoji: '🏰', slots: 4 },
  pvpext:  { label: 'PVP Tribe Ext', emoji: '⚔️', slots: 4 },
  pvpcity: { label: 'PVP Tribe City', emoji: '🏙️', slots: 4 },
  fill:    { label: 'Slot Fillers', emoji: '🔁', slots: 2 },
};
const REGIONS = ['EU', 'NA'];

// Time zones people can pick (Discord allows 25 choices max)
const ZONES = [
  ['Eastern (US/Canada)', 'America/New_York'], ['Central (US/Canada)', 'America/Chicago'],
  ['Mountain (US/Canada)', 'America/Denver'], ['Arizona (no DST)', 'America/Phoenix'],
  ['Pacific (US/Canada)', 'America/Los_Angeles'], ['Alaska', 'America/Anchorage'],
  ['Hawaii', 'Pacific/Honolulu'], ['Atlantic Canada', 'America/Halifax'],
  ['Mexico City', 'America/Mexico_City'], ['Brazil (Sao Paulo)', 'America/Sao_Paulo'],
  ['Argentina', 'America/Argentina/Buenos_Aires'], ['UK / Ireland', 'Europe/London'],
  ['Central Europe', 'Europe/Berlin'], ['Eastern Europe', 'Europe/Athens'],
  ['Moscow / Turkey', 'Europe/Moscow'], ['Dubai', 'Asia/Dubai'], ['India', 'Asia/Kolkata'],
  ['Thailand / Vietnam', 'Asia/Bangkok'], ['China / Singapore / Philippines', 'Asia/Singapore'],
  ['Japan / Korea', 'Asia/Tokyo'], ['Sydney / Melbourne', 'Australia/Sydney'],
  ['Perth', 'Australia/Perth'], ['New Zealand', 'Pacific/Auckland'],
  ['South Africa', 'Africa/Johannesburg'], ['UTC', 'UTC'],
];

function localTime(tz) {
  if (!tz) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date());
  } catch { return null; }
}
const tzLabel = (id) => {
  const t = localTime(db.members[id]?.tz);
  return t ? `🕒 ${t}` : '🕒 *no time zone*';
};
const regionLabel = (id) => {
  const r = db.members[id]?.region;
  return r ? `🌍 **${r}**` : '🌍 *no region*';
};
const playerLine = (id) => `<@${id}>\n　${regionLabel(id)} · ${tzLabel(id)}`;
const COLOR = 0x5865f2;

if (!CFG.token) {
  console.error('Missing DISCORD_TOKEN environment variable.');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,      // privileged – enable in Developer Portal
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildInvites,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,    // privileged – enable in Developer Portal
  ],
});

// ───────────────────────── Helpers ─────────────────────────
const inviteCache = new Map();   // code -> { uses, inviterId, inviterTag }
const activePings = new Map();    // council member id -> interval timer for their /ping reminder
const PING_INTERVAL_MS = 60 * 1000;   // one real @ per minute
const PING_MAX = 5;                   // stops after this many pings, or as soon as they join a voice channel
const idleSince = new Map();     // userId -> timestamp they became muted/deafened

// Raid alerts (driven by "destroyed" lines in the tribe logs)
const RAID = {
  windowMs: (Number(process.env.RAID_WINDOW_MINUTES) || 5) * 60_000,   // how far back we count
  alertAt: Number(process.env.RAID_ALERT_COUNT) || 3,                  // this many destroys -> one @everyone warning
  raidAt: Number(process.env.RAID_COUNT) || 10,                        // this many -> repeating "you're getting raided"
  repeatMs: 60_000,                                                    // repeat every 1 minute
  maxRepeats: Number(process.env.RAID_MAX_REPEATS) || 15,              // safety: stop by itself after this many
  cooldownMs: 10 * 60_000,                                             // quiet period after someone presses Defending
};
const DESTROY_RE = /destroyed|demolished|blown up/i;
const destroyTimes = [];       // timestamps of recent destroy lines
let warnedAt = 0;
let raid = null;               // { timer, sent, count, lastMsg, channelId }
let raidCooldownUntil = 0;

const isCouncil = (member) => member?.roles?.cache?.has(CFG.councilRole);
const ts = (ms, style = 'f') => `<t:${Math.floor(ms / 1000)}:${style}>`;

function fmtDuration(ms) {
  const m = Math.floor(ms / 60_000);
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  return [d && `${d}d`, (d || h) && `${h}h`, `${mm}m`].filter(Boolean).join(' ');
}

function getRec(member) {
  const id = member.id;
  const rec = (db.members[id] ||= {
    name: member.user.username, joinedAt: member.joinedTimestamp || Date.now(), inviter: null, callMs: 0,
  });
  rec.name = member.user.username;
  rec.left = false;
  return rec;
}

// ── Reuse channels that already exist (matched by name, emojis/symbols ignored) ──
const normName = (name) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const CHANNEL_MATCH = {
  afk:       { voice: true, names: ['afk'] },
  rotation:  { names: ['cycle list q', 'cycle list', 'cycle q', 'rotation'] },
  commands:  { names: ['bot commands'] },
  explain:   { names: ['how it works', 'explain'] },
  cleanLogs: { names: ['tribe logs clean'] },
  ping:      { names: ['ping'] },
  roster:    { names: ['tribe list'] },
  raid:      { names: ['raid alerts', 'raid alert', 'raids', 'raid'] },
};

function findExisting(guild, key) {
  const spec = CHANNEL_MATCH[key];
  if (!spec) return null;
  let best = null;
  let bestScore = 0;
  for (const ch of guild.channels.cache.values()) {
    const isVoice = ch.type === ChannelType.GuildVoice;
    const isText = ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement;
    if (spec.voice ? !isVoice : !isText) continue;
    const n = normName(ch.name);
    let score = 0;
    if (spec.names.includes(n)) score = 3;
    else if (!/^mute\b/.test(n) && spec.names.some((a) => ` ${n} `.includes(` ${a} `))) score = 1;
    if (!score) continue;
    if (/[^\x00-\x7F]/.test(ch.name)) score += 0.5;   // emoji-styled names are the real, hand-made ones
    if (score > bestScore) { best = ch; bestScore = score; }
  }
  return best;
}

// Order: existing channel by name -> channel we remembered -> create a new one (last resort)
async function ensureChannel(guild, key, options) {
  let ch = findExisting(guild, key) || (db.channels[key] && guild.channels.cache.get(db.channels[key]));
  if (!ch) ch = await guild.channels.create(options);
  if (db.channels[key] !== ch.id) { db.channels[key] = ch.id; save(); }
  return ch;
}

async function upsert(channel, key, payload) {
  const id = db.messages[key];
  if (id) {
    try {
      const msg = await channel.messages.fetch(id);
      return await msg.edit(payload);
    } catch { /* deleted – repost */ }
  }
  const msg = await channel.send(payload);
  db.messages[key] = msg.id;
  save();
  return msg;
}

const readOnly = (guild) => [
  { id: guild.id, allow: [PermissionFlagsBits.ViewChannel], deny: [PermissionFlagsBits.SendMessages] },
  { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] },
];

// ───────────────────────── Commands ─────────────────────────
const commands = [
  new SlashCommandBuilder().setName('time').setDescription('See when someone joined and how long they have spent in calls')
    .addUserOption((o) => o.setName('user').setDescription('Defaults to you')),
  new SlashCommandBuilder().setName('leaderboard').setDescription('Top 10 members by time spent in calls'),
  new SlashCommandBuilder().setName('tribes').setDescription('View the Main Tribe, PVP Tribe Ext, PVP Tribe City and Slot Fillers'),
  new SlashCommandBuilder().setName('region').setDescription('Set EU or NA (shown on the tribe roster)')
    .addStringOption((o) => o.setName('region').setDescription('Your region').setRequired(true)
      .addChoices(...REGIONS.map((r) => ({ name: r, value: r }))))
    .addUserOption((o) => o.setName('user').setDescription('Council only: set it for someone else')),
  new SlashCommandBuilder().setName('explain').setDescription('How voice time works and how to get the HoF role'),
  new SlashCommandBuilder().setName('hof').setDescription('Hall of Fame standings')
    .addUserOption((o) => o.setName('forgive').setDescription('Council only: clear a member\'s AFK disqualification')),
  new SlashCommandBuilder().setName('message').setDescription('Council only: post a styled announcement box')
    .addStringOption((o) => o.setName('title').setDescription('Title of the box').setRequired(true).setMaxLength(256))
    .addStringOption((o) => o.setName('text').setDescription('Message (type \\n for a new line)').setRequired(true).setMaxLength(3500))
    .addBooleanOption((o) => o.setName('everyone').setDescription('Also ping @everyone'))
    .addChannelOption((o) => o.setName('channel').setDescription('Where to post (default: here)')
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
    .addStringOption((o) => o.setName('color').setDescription('Box colour').addChoices(
      { name: 'Blue', value: '5865f2' }, { name: 'Green', value: '57f287' }, { name: 'Red', value: 'ed4245' },
      { name: 'Gold', value: 'f1c40f' }, { name: 'Purple', value: '9b59b6' }))
    .addStringOption((o) => o.setName('image').setDescription('Optional image URL (https://...)')),
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('@ a member every minute until they join a voice channel (max 5)')
    .addUserOption((option) => option.setName('user').setDescription('Member to remind').setRequired(true)),
  new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Stop your active reminder'),
  new SlashCommandBuilder().setName('raidtest').setDescription('Council only: send a test raid alert (press Defending to stop it)'),
  new SlashCommandBuilder().setName('timezone').setDescription('Set a time zone (shown on the tribe roster)')
    .addStringOption((o) => o.setName('zone').setDescription('Time zone').setRequired(true)
      .addChoices(...ZONES.map(([name, value]) => ({ name, value }))))
    .addUserOption((o) => o.setName('user').setDescription('Council only: set it for someone else')),
  new SlashCommandBuilder().setName('track').setDescription('Council only: see who invited a member and when')
    .addUserOption((o) => o.setName('user').setDescription('Leave empty to list everyone')),
].map((c) => c.toJSON());

const COMMAND_LIST = [
  ['/time [user]', 'When you joined the server and your total time in calls'],
  ['/leaderboard', 'Top 10 members by time spent in calls'],
  ['/tribes', 'View the Main Tribe (4), PVP Tribe Ext (4), PVP Tribe City (4) and Slot Fillers (2) (Council can edit)'],
  ['/region EU|NA [user]', 'Set your region. Council can set it for anyone'],
  ['/timezone zone [user]', 'Set your time zone. Council can set it for anyone'],
  ['/explain', 'How voice time works and how to get the HoF role'],
  ['/hof', 'Hall of Fame standings (who is leading, who is disqualified)'],
  ['/message title text [everyone] [channel]', '**Council only** – post a styled announcement box'],
  ['/ping user', '**Council only** – @ a member every minute until they join a voice channel (max 5)'],
  ['/stop', 'Stop your active /ping'],
  ['/raidtest', '**Council only** – send a test raid alert'],
  ['Raid alerts', `Automatic: ${RAID.alertAt}+ destroyed structures in ${Math.round(RAID.windowMs / 60_000)} min = @everyone warning. ${RAID.raidAt}+ = repeating @everyone every minute until someone presses **Defending**.`],
  ['/track [user]', '**Council only** – who invited a member, and when'],
  ['#rotation buttons', 'Sign up for the Main Tribe or as a Slot Filler (first come, first served)'],
];

// ───────────────────────── Hall of Fame ─────────────────────────
// Ranked by total call time. Any time spent in the AFK channel (including being moved there) disqualifies.
function hofStandings() {
  const all = Object.entries(db.members).filter(([, r]) => !r.left && r.callMs > 0);
  const eligible = all.filter(([, r]) => !(r.afkMs > 0)).sort((a, b) => b[1].callMs - a[1].callMs);
  const dq = all.filter(([, r]) => r.afkMs > 0).sort((a, b) => b[1].callMs - a[1].callMs);
  return { eligible, dq };
}

async function updateHof(guild) {
  let role = db.channels.hofRole && guild.roles.cache.get(db.channels.hofRole);
  if (!role) {
    role = guild.roles.cache.find((r) => r.name === CFG.hofRoleName)
      || await guild.roles.create({ name: CFG.hofRoleName, color: 0xf1c40f, hoist: true, reason: 'Hall of Fame role' });
    db.channels.hofRole = role.id;
    save();
  }
  const winners = new Set(hofStandings().eligible.slice(0, CFG.hofWinners).map(([id]) => id));
  for (const m of role.members.values()) {
    if (!winners.has(m.id)) await m.roles.remove(role, 'No longer top of the HoF').catch(() => {});
  }
  for (const id of winners) {
    const m = guild.members.cache.get(id);
    if (m && !m.roles.cache.has(role.id)) await m.roles.add(role, 'Top call time').catch((e) => console.warn('HoF role add failed:', e.message));
  }
}

function explainEmbed() {
  const afkMin = Math.round(CFG.afkMs / 60_000);
  return new EmbedBuilder().setColor(0xf1c40f).setTitle('⏱️ How Voice Time & the HoF Role Work')
    .setDescription(
      '**How time is counted**\n' +
      'Every minute you are in a voice channel adds one minute to your total. It is automatic – check yours with `/time` and the top 10 with `/leaderboard`.\n\n' +
      '**How to get the HoF role 🏆**\n' +
      `The **${CFG.hofWinners} members with the most voice time** get the **${CFG.hofRoleName}** role and the HoF rewards. The role updates automatically every hour and whenever someone runs \`/hof\`.\n\n` +
      '**⚠️ Do not go AFK**\n' +
      `If you sit muted/deafened for **${afkMin} minutes** you get moved to the AFK channel – and **any AFK time disqualifies you from the HoF rewards.** Stay active in the call to stay in the race.`)
    .setFooter({ text: 'Council can clear a disqualification with /hof forgive.' });
}

// ───────────────────────── Tribes ─────────────────────────
function tribesPayload() {
  const embed = new EmbedBuilder().setColor(COLOR).setTitle('🦖 Tribe Roster')
    .setDescription('Council can use the buttons below to pick members. `?` means an open slot. Set yours with `/region` and `/timezone`.');
  for (const [key, meta] of Object.entries(TRIBES)) {
    const ids = db.tribes[key] || [];
    const lines = Array.from({ length: meta.slots }, (_, i) =>
      `**${i + 1}.** ${ids[i] ? playerLine(ids[i]) : '`?`'}`);
    embed.addFields({ name: `${meta.emoji} ${meta.label} (${ids.length}/${meta.slots})`, value: lines.join('\n'), inline: true });
  }
  const row = new ActionRowBuilder().addComponents(
    ...Object.entries(TRIBES).map(([key, meta]) =>
      new ButtonBuilder().setCustomId(`tribe_edit:${key}`).setLabel(`Edit ${meta.label}`).setStyle(ButtonStyle.Secondary)),
  );
  return { embeds: [embed], components: [row] };
}

async function refreshTribesMessage() {
  const ref = db.messages.tribes;
  if (!ref?.c) return;
  try {
    const ch = await client.channels.fetch(ref.c);
    const msg = await ch.messages.fetch(ref.m);
    await msg.edit(tribesPayload());
  } catch { /* message gone */ }
}

// ───────────────────────── Rotation queue ─────────────────────────
function rotationPayload() {
  const section = (type) => {
    const list = db.queue.filter((q) => q.type === type).sort((a, b) => a.at - b.at);
    return list.length
      ? list.map((q, i) => `**${i + 1}.** <@${q.id}> – ${ts(q.at, 'R')} · ${tzLabel(q.id)}`).join('\n')
      : '*Nobody yet*';
  };
  const embed = new EmbedBuilder().setColor(COLOR).setTitle('🔄 Tribe Rotation Queue')
    .setDescription(
      `Press a button to sign up. The list is ordered **first to last**.\n` +
      `You must be in a tribe voice call – if you are not (or you get moved to AFK) for **${Math.round(CFG.slotMs / 60_000)} minutes**, you lose your spot.`)
    .addFields(
      { name: '🏰 Main Tribe', value: section('main') },
      { name: '🔁 Slot Fillers', value: section('fill') },
    );
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('rot:main').setLabel('Main Tribe').setEmoji('🏰').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('rot:fill').setLabel('Slot Filler').setEmoji('🔁').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('rot:leave').setLabel('Leave queue').setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [embed], components: [row] };
}

async function refreshRotation(guild) {
  const ch = guild.channels.cache.get(db.channels.rotation);
  if (ch) await upsert(ch, 'rotation', rotationPayload());
}

// ───────────────────────── Setup channels ─────────────────────────
async function setupChannels(guild) {
  await guild.channels.fetch();

  await ensureChannel(guild, 'afk', {
    name: '💤 AFK', type: ChannelType.GuildVoice, reason: 'AFK channel for inactive members',
  });

  const rotation = await ensureChannel(guild, 'rotation', {
    name: 'rotation', type: ChannelType.GuildText, topic: 'Sign up for the Main Tribe or as a Slot Filler.',
    permissionOverwrites: readOnly(guild),
  });
  await refreshRotation(guild);

  const cmds = await ensureChannel(guild, 'commands', {
    name: 'bot-commands', type: ChannelType.GuildText, topic: 'Everything this bot can do.',
    permissionOverwrites: readOnly(guild),
  });
  const embed = new EmbedBuilder().setColor(COLOR).setTitle('📖 Bot Commands')
    .setDescription(COMMAND_LIST.map(([c, d]) => `**${c}**\n${d}`).join('\n\n'))
    .setFooter({ text: 'Voice time is tracked automatically – no setup needed.' });
  await upsert(cmds, 'commandList', { embeds: [embed] });

  const explain = await ensureChannel(guild, 'explain', {
    name: 'how-it-works', type: ChannelType.GuildText, topic: 'How voice time works and how to get the HoF role.',
    permissionOverwrites: readOnly(guild),
  });
  await upsert(explain, 'explainMsg', { embeds: [explainEmbed()] });

  await ensureChannel(guild, 'cleanLogs', {
    name: 'tribe-logs-clean', type: ChannelType.GuildText, topic: 'Colour-coded, cleaned-up copy of the raw tribe logs.',
    permissionOverwrites: readOnly(guild),
  });
  await ensureChannel(guild, 'raid', {
    name: 'raid-alerts', type: ChannelType.GuildText, topic: 'Raid alerts. Press Defending to stop them.',
    permissionOverwrites: readOnly(guild),
  });
  return rotation;
}

// ───────────────────────── Invite tracking ─────────────────────────
async function cacheInvites(guild) {
  try {
    const invites = await guild.invites.fetch();
    inviteCache.clear();
    invites.forEach((i) => inviteCache.set(i.code, { uses: i.uses ?? 0, inviterId: i.inviter?.id, inviterTag: i.inviter?.username }));
  } catch (e) {
    console.warn('Could not fetch invites (need Manage Server):', e.message);
  }
}

client.on(Events.InviteCreate, (i) =>
  inviteCache.set(i.code, { uses: i.uses ?? 0, inviterId: i.inviter?.id, inviterTag: i.inviter?.username }));
client.on(Events.InviteDelete, (i) => inviteCache.delete(i.code));

client.on(Events.GuildMemberAdd, async (member) => {
  if (member.guild.id !== CFG.guildId) return;
  const rec = getRec(member);
  rec.joinedAt = Date.now();
  rec.callMs = rec.callMs || 0;

  let used = null;
  try {
    const fresh = await member.guild.invites.fetch();
    for (const inv of fresh.values()) {
      const old = inviteCache.get(inv.code);
      if (old && (inv.uses ?? 0) > old.uses) { used = inv; break; }
      if (!old && (inv.uses ?? 0) > 0) used = inv; // brand-new invite that was already used
    }
    inviteCache.clear();
    fresh.forEach((i) => inviteCache.set(i.code, { uses: i.uses ?? 0, inviterId: i.inviter?.id, inviterTag: i.inviter?.username }));
  } catch { /* missing permission */ }

  rec.inviter = used
    ? { id: used.inviter?.id || null, tag: used.inviter?.username || 'Unknown', code: used.code }
    : null;
  save();

  const ch = member.guild.channels.cache.get(CFG.welcomeChannel);
  if (ch) {
    const embed = new EmbedBuilder().setColor(0x57f287).setTitle('👋 Welcome!')
      .setDescription(`${member} just joined.\nInvited by: ${rec.inviter?.id ? `<@${rec.inviter.id}>` : '*unknown*'}`)
      .setThumbnail(member.user.displayAvatarURL()).setTimestamp();
    ch.send({ embeds: [embed] }).catch(() => {});
  }
});

client.on(Events.GuildMemberRemove, (member) => {
  if (db.members[member.id]) { db.members[member.id].left = true; save(); }
});

// ───────────────────────── Voice tracking + AFK mover ─────────────────────────
client.on(Events.VoiceStateUpdate, (oldS, newS) => {
  if (newS.member?.user.bot) return;
  const id = newS.id;
  if (!newS.channelId || newS.channelId === db.channels.afk) { idleSince.delete(id); return; }
  const idle = newS.selfMute || newS.selfDeaf || newS.serverMute || newS.serverDeaf;
  if (idle && !idleSince.has(id)) idleSince.set(id, Date.now());
  if (!idle) idleSince.delete(id);
});

async function tick(guild) {
  const now = Date.now();
  const afkId = db.channels.afk;
  const tribeVcIds = new Set(Object.values(CFG.tribeVcs));

  // 1) call time + AFK mover (runs once a minute, so nothing is lost on restart beyond ~1 min)
  const inTribeVc = new Set();
  for (const vs of guild.voiceStates.cache.values()) {
    if (!vs.channelId || vs.member?.user.bot) continue;
    const rec = getRec(vs.member);
    rec.callMs += 60_000;
    if (afkId && vs.channelId === afkId) rec.afkMs = (rec.afkMs || 0) + 60_000;   // AFK time disqualifies from HoF
    if (tribeVcIds.has(vs.channelId)) inTribeVc.add(vs.id);

    if (afkId && vs.channelId !== afkId) {
      const since = idleSince.get(vs.id);
      if (since && now - since >= CFG.afkMs) {
        idleSince.delete(vs.id);
        vs.member.voice.setChannel(afkId, 'Inactive too long').catch((e) => console.warn('AFK move failed:', e.message));
      }
    }
  }

  // 2) rotation: drop people who haven't been in a tribe call for SLOT_MINUTES
  let changed = false;
  db.queue = db.queue.filter((q) => {
    if (inTribeVc.has(q.id)) { q.lastSeen = now; return true; }
    if (now - q.lastSeen > CFG.slotMs) { changed = true; return false; }
    return true;
  });
  if (changed) await refreshRotation(guild);
  save();
}

// ───────────────────────── Raid alerts ─────────────────────────
const defendRow = () => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId('raid:defend').setLabel('Defending').setEmoji('🛡️').setStyle(ButtonStyle.Success),
);

function raidEmbed() {
  const mins = Math.round(RAID.windowMs / 60_000);
  return new EmbedBuilder().setColor(0xed4245).setTitle('🚨 YOU\'RE GETTING RAIDED!')
    .setDescription(
      `**${raid.count}+ structures** were destroyed in the last ${mins} minutes.\n` +
      'Get in the call and defend!\n\nPress **Defending** to stop these alerts.')
    .setFooter({ text: `Alert ${raid.sent}/${RAID.maxRepeats} · repeats every minute until someone presses Defending` })
    .setTimestamp();
}

async function startRaid(guild, count) {
  const ch = guild.channels.cache.get(db.channels.raid);
  if (!ch || raid) return;
  raid = { timer: null, sent: 0, count, lastMsg: null, channelId: ch.id };
  const send = async () => {
    if (!raid) return;
    if (raid.sent >= RAID.maxRepeats) return endRaid(null);
    raid.sent++;
    if (raid.lastMsg) await raid.lastMsg.edit({ components: [] }).catch(() => {});   // only the newest alert keeps the button
    raid.lastMsg = await ch.send({
      content: '@everyone',
      embeds: [raidEmbed()],
      components: [defendRow()],
      allowedMentions: { parse: ['everyone'] },
    }).catch((e) => { console.warn('Raid alert failed:', e.message); return raid?.lastMsg || null; });
  };
  await send();
  if (raid) raid.timer = setInterval(send, RAID.repeatMs);
}

async function endRaid(user) {
  if (!raid) return;
  const { timer, lastMsg, channelId } = raid;
  clearInterval(timer);
  raid = null;
  raidCooldownUntil = Date.now() + RAID.cooldownMs;
  destroyTimes.length = 0;
  if (lastMsg) await lastMsg.edit({ components: [] }).catch(() => {});
  const ch = client.channels.cache.get(channelId);
  if (ch) {
    const text = user
      ? `🛡️ ${user} is defending – raid alerts stopped.`
      : `⏹️ Raid alerts stopped automatically after ${RAID.maxRepeats} reminders.`;
    ch.send({ embeds: [new EmbedBuilder().setColor(0x57f287).setDescription(text).setTimestamp()], allowedMentions: { parse: [] } }).catch(() => {});
  }
}

function trackDestroy(guild, line) {
  if (!DESTROY_RE.test(line) || /decay/i.test(line)) return;   // ignore natural decay
  const now = Date.now();
  if (now < raidCooldownUntil) return;
  destroyTimes.push(now);
  while (destroyTimes.length && now - destroyTimes[0] > RAID.windowMs) destroyTimes.shift();
  if (raid) return;
  const count = destroyTimes.length;
  if (count >= RAID.raidAt) return startRaid(guild, count);
  if (count >= RAID.alertAt && now - warnedAt > RAID.windowMs) {
    warnedAt = now;
    const ch = guild.channels.cache.get(db.channels.raid);
    if (!ch) return;
    const embed = new EmbedBuilder().setColor(0xe67e22).setTitle('⚠️ Structures are being destroyed')
      .setDescription(`${count} structures destroyed in the last ${Math.round(RAID.windowMs / 60_000)} minutes. Keep an eye on the base!`)
      .setTimestamp();
    ch.send({ content: '@everyone', embeds: [embed], allowedMentions: { parse: ['everyone'] } }).catch(() => {});
  }
}

// ───────────────────────── Tribe log cleaner ─────────────────────────
const LOG_RULES = [
  [/killed|was slain|died|starved/i, '💀', 0xed4245, 'KILL'],
  [/destroyed|demolished|blown up/i, '💥', 0xe67e22, 'DESTROYED'],
  [/tamed|claimed|imprinted|hatched/i, '🦖', 0x57f287, 'TAME'],
  [/joined|added|promoted|demoted|left|removed|kicked/i, '👥', 0x3498db, 'TRIBE'],
];

// Plain, organised lines (no embed box):  💥 **DESTROYED** · `Day 12, 14:03:22` Your Metal Wall was destroyed!
function formatLogLines(text) {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [, emoji, , label] = LOG_RULES.find(([re]) => re.test(l)) || [null, '📜', 0, 'LOG'];
    const m = l.match(/^(Day \d+, \d{1,2}:\d{2}:\d{2})\s*[:\-–]?\s*(.*)$/i);
    const when = m ? m[1] : null;
    const body = m ? m[2] : l;
    return `${emoji} **${label}** · ${when ? `\`${when}\` ` : ''}${body}`;
  });
}

client.on(Events.MessageCreate, async (msg) => {
  if (msg.channelId !== CFG.tribeLogsChannel || msg.author.id === client.user.id) return;
  const raw = [msg.content, ...msg.embeds.map((e) => [e.title, e.description].filter(Boolean).join('\n'))]
    .filter(Boolean).join('\n');
  if (!raw.trim()) return;
  const text = raw.replace(/<\/?RichColor[^>]*>/gi, '').replace(/<\/>/g, '').trim();
  for (const line of text.split('\n')) trackDestroy(msg.guild, line);
  const out = msg.guild.channels.cache.get(db.channels.cleanLogs);
  if (!out) return;
  let chunk = '';
  for (const l of formatLogLines(text)) {
    if (chunk.length + l.length + 1 > 1900) { out.send({ content: chunk, allowedMentions: { parse: [] } }).catch(() => {}); chunk = ''; }
    chunk += (chunk ? '\n' : '') + l;
  }
  if (chunk) out.send({ content: chunk, allowedMentions: { parse: [] } }).catch(() => {});
});

// ───────────────────────── Interactions ─────────────────────────
client.on(Events.InteractionCreate, async (i) => {
  try {
    if (i.isChatInputCommand()) return await onCommand(i);
    if (i.isButton()) return await onButton(i);
    if (i.isUserSelectMenu()) return await onSelect(i);
  } catch (e) {
    console.error(e);
    if (!i.replied && !i.deferred) i.reply({ content: 'Something went wrong.', flags: 64 }).catch(() => {});
  }
});

async function onCommand(i) {
  if (i.commandName === 'time') {
    const user = i.options.getUser('user') || i.user;
    const rec = db.members[user.id];
    const embed = new EmbedBuilder().setColor(COLOR).setTitle(`⏱️ ${user.username}`).setThumbnail(user.displayAvatarURL())
      .addFields(
        { name: 'Joined the server', value: rec ? ts(rec.joinedAt, 'F') : '*Unknown*', inline: true },
        { name: 'Time in calls', value: rec ? fmtDuration(rec.callMs) : '0m', inline: true },
        { name: 'Local time', value: rec?.tz ? localTime(rec.tz) : '*not set – use /timezone*', inline: true },
      );
    return i.reply({ embeds: [embed] });
  }

  if (i.commandName === 'leaderboard') {
    const top = Object.entries(db.members).sort((a, b) => b[1].callMs - a[1].callMs).slice(0, 10);
    const medals = ['🥇', '🥈', '🥉'];
    const lines = top.map(([id, r], n) => `${medals[n] || `**${n + 1}.**`} <@${id}> – ${fmtDuration(r.callMs)}`);
    const embed = new EmbedBuilder().setColor(COLOR).setTitle('🏆 Call Time Leaderboard')
      .setDescription(lines.join('\n') || '*No call time recorded yet*');
    return i.reply({ embeds: [embed] });
  }

  if (i.commandName === 'timezone') {
    const target = i.options.getUser('user') || i.user;
    if (target.id !== i.user.id && !isCouncil(i.member)) {
      return i.reply({ content: 'Only the Council can set time zones for other people.', flags: 64 });
    }
    const tz = i.options.getString('zone');
    const m = await i.guild.members.fetch(target.id).catch(() => null);
    if (!m) return i.reply({ content: 'That person is not in the server.', flags: 64 });
    getRec(m).tz = tz;
    save();
    await i.reply({ content: `🕒 Set ${target} to **${ZONES.find(([, v]) => v === tz)?.[0] || tz}** (it's ${localTime(tz)} for them).`, flags: 64 });
    return refreshTribesMessage();
  }

  if (i.commandName === 'region') {
    const target = i.options.getUser('user') || i.user;
    if (target.id !== i.user.id && !isCouncil(i.member)) {
      return i.reply({ content: 'Only the Council can set regions for other people.', flags: 64 });
    }
    const m = await i.guild.members.fetch(target.id).catch(() => null);
    if (!m) return i.reply({ content: 'That person is not in the server.', flags: 64 });
    const region = i.options.getString('region');
    getRec(m).region = region;
    save();
    await i.reply({ content: `🌍 Set ${target} to **${region}**.`, flags: 64 });
    return refreshTribesMessage();
  }

  if (i.commandName === 'explain') return i.reply({ embeds: [explainEmbed()] });

  if (i.commandName === 'hof') {
    const forgive = i.options.getUser('forgive');
    if (forgive) {
      if (!isCouncil(i.member)) return i.reply({ content: 'Only the Council can do that.', flags: 64 });
      if (db.members[forgive.id]) { db.members[forgive.id].afkMs = 0; save(); }
    }
    await i.deferReply();
    await updateHof(i.guild).catch((e) => console.warn('HoF update failed:', e.message));
    const { eligible, dq } = hofStandings();
    const medals = ['🥇', '🥈', '🥉'];
    const top = eligible.slice(0, 10).map(([id, r], n) => `${medals[n] || `**${n + 1}.**`} <@${id}> – ${fmtDuration(r.callMs)}${n < CFG.hofWinners ? ' 🏆' : ''}`);
    const out = dq.slice(0, 10).map(([id, r]) => `❌ <@${id}> – ${fmtDuration(r.callMs)} (AFK ${fmtDuration(r.afkMs)})`);
    const embed = new EmbedBuilder().setColor(0xf1c40f).setTitle('🏆 Hall of Fame')
      .setDescription(`Top **${CFG.hofWinners}** with the most voice time get the **${CFG.hofRoleName}** role. AFK time = disqualified.`)
      .addFields(
        { name: 'Standings', value: top.join('\n') || '*Nobody yet*' },
        { name: 'Disqualified (AFK)', value: out.join('\n') || '*Nobody 🎉*' },
      );
    return i.editReply({ embeds: [embed] });
  }

  if (i.commandName === 'message') {
    if (!isCouncil(i.member)) return i.reply({ content: 'Only the Council can use this.', flags: 64 });
    const everyone = i.options.getBoolean('everyone') || false;
    const channel = i.options.getChannel('channel') || i.channel;
    const image = i.options.getString('image');
    const embed = new EmbedBuilder()
      .setColor(parseInt(i.options.getString('color') || '5865f2', 16))
      .setTitle(i.options.getString('title'))
      .setDescription(i.options.getString('text').replace(/\\n/g, '\n'))
      .setFooter({ text: `Posted by ${i.user.username}`, iconURL: i.user.displayAvatarURL() })
      .setTimestamp();
    if (image && /^https:\/\//i.test(image)) embed.setImage(image);
    await channel.send({
      content: everyone ? '@everyone' : undefined,
      embeds: [embed],
      allowedMentions: { parse: everyone ? ['everyone'] : [] },
    });
    return i.reply({ content: `✅ Posted in ${channel}.`, flags: 64 });
  }

  if (i.commandName === 'ping') {
    if (!isCouncil(i.member)) {
      return i.reply({ content: 'Only the Council can use this.', flags: 64 });
    }

    const target = i.options.getUser('user');

    if (target.bot) {
      return i.reply({ content: "You can't select a bot.", flags: 64 });
    }

    if (activePings.has(i.user.id)) {
      return i.reply({ content: 'You already have an active reminder. Use /stop first.', flags: 64 });
    }

    const inVoice = () => !!i.guild.voiceStates.cache.get(target.id)?.channelId;
    if (inVoice()) {
      return i.reply({ content: `${target.username} is already in a voice channel.`, flags: 64 });
    }

    const pingChannel = (db.channels.ping && i.guild.channels.cache.get(db.channels.ping)) || i.channel;
    let sent = 0;

    const stopPing = () => {
      clearInterval(timer);
      activePings.delete(i.user.id);
    };

    const timer = setInterval(async () => {
      if (inVoice() || sent >= PING_MAX) return stopPing();
      sent++;
      try {
        await pingChannel.send({
          content: `<@${target.id}> You are wanted in the call! (${sent}/${PING_MAX})`,
          allowedMentions: { users: [target.id] },
        });
      } catch (error) {
        console.error('Reminder failed:', error);
        return stopPing();
      }
      if (sent >= PING_MAX) stopPing();
    }, PING_INTERVAL_MS);

    activePings.set(i.user.id, timer);

    return i.reply({
      content: `Pinging ${target.username} every minute until they join a voice channel (max ${PING_MAX}). Use /stop to end it.`,
      flags: 64,
    });
  }

  if (i.commandName === 'stop') {
    const timer = activePings.get(i.user.id);

    if (!timer) {
      return i.reply({ content: 'You do not have an active reminder.', flags: 64 });
    }

    clearInterval(timer);
    activePings.delete(i.user.id);

    return i.reply({ content: 'Your reminder has been stopped.', flags: 64 });
  }

  if (i.commandName === 'raidtest') {
    if (!isCouncil(i.member)) return i.reply({ content: 'Only the Council can use this.', flags: 64 });
    if (raid) return i.reply({ content: 'A raid alert is already running.', flags: 64 });
    raidCooldownUntil = 0;
    await i.reply({ content: '🚨 Sending a test raid alert in the raid-alerts channel.', flags: 64 });
    return startRaid(i.guild, RAID.raidAt);
  }

  if (i.commandName === 'tribes') {
    await i.reply(tribesPayload());
    const msg = await i.fetchReply();
    db.messages.tribes = { c: msg.channelId, m: msg.id };
    return save();
  }

  if (i.commandName === 'track') {
    if (!isCouncil(i.member)) return i.reply({ content: 'Only the Council can use this.', flags: 64 });
    const user = i.options.getUser('user');
    const line = (id, r) => {
      const who = r.inviter?.id ? `<@${r.inviter.id}>` : r.inviter?.tag || '*unknown / joined before the bot*';
      return `<@${id}> ← ${who}${r.inviter?.code ? ` (\`${r.inviter.code}\`)` : ''} · ${ts(r.joinedAt, 'f')}`;
    };
    if (user) {
      const r = db.members[user.id];
      if (!r) return i.reply({ content: 'No record for that member.', flags: 64 });
      const embed = new EmbedBuilder().setColor(COLOR).setTitle(`🔎 ${user.username}`).setThumbnail(user.displayAvatarURL())
        .setDescription(line(user.id, r));
      return i.reply({ embeds: [embed], flags: 64 });
    }
    const all = Object.entries(db.members).filter(([, r]) => !r.left).sort((a, b) => b[1].joinedAt - a[1].joinedAt);
    let desc = '';
    let shown = 0;
    for (const [id, r] of all) {
      const l = line(id, r) + '\n';
      if (desc.length + l.length > 3900) break;
      desc += l; shown++;
    }
    if (shown < all.length) desc += `\n…and ${all.length - shown} more – use \`/track user:\` for a specific person.`;
    const embed = new EmbedBuilder().setColor(COLOR).setTitle('🔎 Invite Tracker').setDescription(desc || '*No members tracked yet*');
    return i.reply({ embeds: [embed], flags: 64 });
  }
}

async function onButton(i) {
  if (i.customId.startsWith('tribe_edit:')) {
    if (!isCouncil(i.member)) return i.reply({ content: 'Only the Council can edit tribes.', flags: 64 });
    const key = i.customId.split(':')[1];
    const menu = new UserSelectMenuBuilder().setCustomId(`tribe_set:${key}`)
      .setPlaceholder(`Pick up to ${TRIBES[key].slots} members for ${TRIBES[key].label}`).setMinValues(0).setMaxValues(TRIBES[key].slots);
    if (db.tribes[key]?.length) menu.setDefaultUsers(db.tribes[key]);
    return i.reply({ content: `Choose the members for **${TRIBES[key].label}**:`, components: [new ActionRowBuilder().addComponents(menu)], flags: 64 });
  }

  if (i.customId === 'raid:defend') {
    if (!raid) return i.reply({ content: 'The raid alert has already stopped.', flags: 64 });
    await endRaid(i.user);
    return i.reply({ content: '🛡️ Raid alerts stopped. Good luck!', flags: 64 });
  }

  if (i.customId.startsWith('rot:')) {
    const action = i.customId.split(':')[1];
    const existing = db.queue.find((q) => q.id === i.user.id);
    if (action === 'leave') {
      db.queue = db.queue.filter((q) => q.id !== i.user.id);
      await i.reply({ content: 'You left the queue.', flags: 64 });
    } else {
      if (existing) existing.type = action;   // keep original position
      else db.queue.push({ id: i.user.id, type: action, at: Date.now(), lastSeen: Date.now() });
      const mins = Math.round(CFG.slotMs / 60_000);
      await i.reply({ content: `You're in the **${action === 'main' ? 'Main Tribe' : 'Slot Filler'}** queue. Join a tribe call within ${mins} minutes or you'll lose your spot.`, flags: 64 });
    }
    save();
    return refreshRotation(i.guild);
  }
}

async function onSelect(i) {
  if (!i.customId.startsWith('tribe_set:')) return;
  if (!isCouncil(i.member)) return i.reply({ content: 'Only the Council can edit tribes.', flags: 64 });
  const key = i.customId.split(':')[1];
  const picked = i.values.filter((id) => !i.users.get(id)?.bot);
  for (const k of Object.keys(db.tribes)) {
    if (k !== key) db.tribes[k] = db.tribes[k].filter((id) => !picked.includes(id)); // one tribe per person
  }
  db.tribes[key] = picked;
  save();
  await i.update({ content: `✅ **${TRIBES[key].label}** updated.`, components: [] });
  await refreshTribesMessage();
}

// ───────────────────────── Startup ─────────────────────────
client.once(Events.ClientReady, async () => {
  console.log(`Logged in as ${client.user.tag}`);
  const guild = await client.guilds.fetch(CFG.guildId);

  await new REST({ version: '10' }).setToken(CFG.token)
    .put(Routes.applicationGuildCommands(CFG.clientId, CFG.guildId), { body: commands });

  await guild.members.fetch();
  guild.members.cache.forEach((m) => { if (!m.user.bot) getRec(m); });
  guild.voiceStates.cache.forEach((vs) => {
    if (vs.member?.user.bot || !vs.channelId) return;
    if (vs.selfMute || vs.selfDeaf || vs.serverMute || vs.serverDeaf) idleSince.set(vs.id, Date.now());
  });
  save();

  // migrate data from the old 6-man / PvP version
  db.tribes = {
    main: (db.tribes.main || []).slice(0, TRIBES.main.slots),
    pvpext: (db.tribes.pvpext || db.tribes.pvp || []).slice(0, TRIBES.pvpext.slots),
    pvpcity: (db.tribes.pvpcity || []).slice(0, TRIBES.pvpcity.slots),
    fill: (db.tribes.fill || []).slice(0, TRIBES.fill.slots),
  };
  db.queue.forEach((q) => { if (q.type === 'pvp') q.type = 'fill'; });
  save();

  await setupChannels(guild);

  const pingCh = findExisting(guild, 'ping');
  if (pingCh) db.channels.ping = pingCh.id;
  const rosterCh = findExisting(guild, 'roster');
  if (rosterCh && !db.messages.tribes?.m) {
    try {
      const m = await rosterCh.send(tribesPayload());
      db.messages.tribes = { c: m.channelId, m: m.id };
    } catch (e) { console.warn('Could not post roster in tribe-list:', e.message); }
  }
  save();

  await updateHof(guild).catch((e) => console.warn('HoF update failed:', e.message));
  await cacheInvites(guild);
  let n = 0;
  setInterval(() => {
    tick(guild).catch(console.error);
    if (++n % 5 === 0) refreshTribesMessage().catch(() => {});   // keep local times fresh
    if (n % 60 === 0) updateHof(guild).catch((e) => console.warn('HoF update failed:', e.message));
  }, 60_000);
  console.log('Bot ready.');
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { saveNow(); process.exit(0); });
}
process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));

client.login(CFG.token);
